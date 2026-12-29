// Windows x64 host for the managed Qwen shared-cache preset. The Gateway
// verifies the server ABI and model identity before invoking this executable.
// Sample only the two read-only model mappings in this process, never chat
// data.
#define NOMINMAX
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>
#include <windows.h>

#include <psapi.h>

namespace fs = std::filesystem;
namespace {
constexpr size_t page = 4096;
constexpr size_t maxPages = 4'400'000; // Cap speculative reads below 17 GiB.
struct View {
  const unsigned char *address = nullptr;
  size_t length = 0;
};
using Views = std::array<View, 2>;
using Bitmap = std::vector<unsigned char>;

void notify(const char *stage) {
  std::printf("GCQWEN %s\n", stage);
  std::fflush(stdout);
}
void check(bool ok) {
  if (!ok)
    throw std::runtime_error("Qwen page profile unavailable");
}

Views findViews(const fs::path &first) {
  auto second = first.wstring();
  second.replace(second.rfind(L"00001-of-00002.gguf"), 5, L"00002");
  wchar_t volume[512];
  check(QueryDosDeviceW(first.root_name().c_str(), volume, 512) != 0);
  const std::array<std::wstring, 2> names = {
      std::wstring(volume) + first.wstring().substr(2),
      std::wstring(volume) + second.substr(2)};
  const std::array<size_t, 2> bytes = {fs::file_size(first),
                                       fs::file_size(second)};
  check(bytes[0] == 23664328800ull && bytes[1] == 11520258240ull);
  for (int attempt = 0; attempt < 800; ++attempt) {
    Views views{};
    MEMORY_BASIC_INFORMATION region{};
    for (uintptr_t at = 0;
         VirtualQuery(reinterpret_cast<void *>(at), &region, sizeof(region));
         at = reinterpret_cast<uintptr_t>(region.BaseAddress) +
              region.RegionSize) {
      if (region.Type != MEM_MAPPED || region.State != MEM_COMMIT ||
          region.Protect != PAGE_READONLY ||
          region.BaseAddress != region.AllocationBase ||
          region.RegionSize < bytes[1])
        continue;
      wchar_t name[1024]{};
      auto len = GetMappedFileNameW(GetCurrentProcess(), region.BaseAddress,
                                    name, 1024);
      if (!len || len >= 1024)
        continue;
      for (size_t i = 0; i < 2; ++i) {
        if (_wcsicmp(names[i].c_str(), name) == 0 &&
            region.RegionSize >= bytes[i] &&
            region.RegionSize < bytes[i] + 65536) {
          views[i] = {static_cast<const unsigned char *>(region.BaseAddress),
                      (bytes[i] + page - 1) / page};
        }
      }
    }
    if (views[0].address && views[1].address)
      return views;
    Sleep(12);
  }
  throw std::runtime_error("Mappings unavailable");
}

Bitmap resident(const Views &views) {
  std::vector<PSAPI_WORKING_SET_EX_INFORMATION> info(32768);
  Bitmap bits;
  bits.reserve(views[0].length + views[1].length);
  for (auto v : views) {
    for (size_t i = 0; i < v.length; i += info.size()) {
      auto m = std::min(info.size(), v.length - i);
      for (size_t k = 0; k < m; k++)
        info[k].VirtualAddress =
            const_cast<unsigned char *>(v.address + page * (i + k));
      check(QueryWorkingSetEx(GetCurrentProcess(), info.data(),
                              DWORD(m * sizeof(info[0]))) != 0);
      for (size_t k = 0; k < m; k++)
        bits.push_back(
            static_cast<unsigned char>(info[k].VirtualAttributes.Valid));
    }
  }
  return bits;
}

// 2 = needed during model initialization, 1 = first touched by warm-up.
size_t checkedPageCount(const Bitmap &bits) {
  size_t early = 0, warm = 0;
  for (auto b : bits) {
    check(b <= 2);
    early += b == 2;
    warm += b == 1;
  }
  check(early && warm && early + warm <= maxPages);
  return early + warm;
}

void profile(const fs::path &model, const fs::path &output) {
  check(std::getchar() == 'a');
  auto views = findViews(model);
  auto initial = resident(views);
  notify("initial");
  check(std::getchar() == 'b');
  auto bits = resident(views);
  for (size_t i = 0; i < bits.size(); i++)
    bits[i] = initial[i] ? 2 : bits[i];
  checkedPageCount(bits);
  auto file = CreateFileW(output.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                          FILE_ATTRIBUTE_NORMAL, nullptr);
  check(file != INVALID_HANDLE_VALUE);
  DWORD written = 0;
  bool ok =
      WriteFile(file, bits.data(), DWORD(bits.size()), &written, nullptr) != 0;
  CloseHandle(file);
  check(ok && written == bits.size());
  notify("profiled");
}

void preload(const fs::path &model, const fs::path &input) {
  // Decode the validated page profile while the server initializes Vulkan
  // and maps the shards. Do not create duplicate mappings or pin any pages.
  constexpr size_t firstPages = (23664328800ull + page - 1) / page;
  constexpr size_t secondPages = (11520258240ull + page - 1) / page;
  Bitmap bits(firstPages + secondPages);
  std::ifstream stream(input, std::ios::binary);
  check(static_cast<bool>(
      stream.read(reinterpret_cast<char *>(bits.data()), bits.size())));
  check(stream.peek() == std::ifstream::traits_type::eof());
  std::vector<unsigned> offsets;
  offsets.reserve(checkedPageCount(bits));
  auto collect = [&](unsigned char group) {
    for (unsigned i = 0; i < bits.size(); ++i)
      if (bits[i] == group)
        offsets.push_back(i);
  };
  collect(2);
  const auto split = offsets.size();
  collect(1);
  notify("offsets_ready");
  const auto views = findViews(model);
  check(views[0].length == firstPages && views[1].length == secondPages);
  notify("preloading");
  // Balance by selected pages, preserving locality within each group.
  constexpr size_t workerCount = 8;
  std::array<std::jthread, workerCount> workers;
  for (size_t k = 0; k < workerCount; k++)
    workers[k] = std::jthread([&, k] {
      auto touch = [&](size_t first, size_t end) {
        auto start = first + (end - first) * k / workerCount;
        auto stop = first + (end - first) * (k + 1) / workerCount;
        for (size_t i = start; i < stop; i++) {
          auto p = offsets[i];
          auto addr = p < views[0].length
                          ? views[0].address + page * p
                          : views[1].address + page * (p - views[0].length);
          // Fault in this page without pinning it.
          (void)*static_cast<const volatile unsigned char *>(addr);
        }
      };
      touch(0, split);
      touch(split, offsets.size());
    });
  for (auto &worker : workers)
    worker.join();
  notify("preloaded");
}
} // namespace

int main(int argc, char **argv) {
  if (argc < 10 || std::string(argv[4]) != "-m" ||
      !std::getenv("LLAMA_API_KEY"))
    return 2;
  auto bin = fs::path(argv[1]).parent_path();
  if (!bin.is_absolute() ||
      !SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 |
                                LOAD_LIBRARY_SEARCH_USER_DIRS) ||
      !AddDllDirectory(bin.c_str()))
    return 3;
  auto mod = LoadLibraryExW((bin / "llama-server-impl.dll").c_str(), nullptr,
                            LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
  if (!mod)
    return 4;
  auto run = reinterpret_cast<int (*)(int, char **)>(
      GetProcAddress(mod, "?llama_server@@YAHHPEAPEAD@Z"));
  auto backends = reinterpret_cast<void (*)(const char *)>(GetProcAddress(
      GetModuleHandleW(L"ggml.dll"), "ggml_backend_load_all_from_path"));
  if (!run || !backends)
    return 5;
  notify("dll_ready");
  std::thread([model = fs::path(argv[5]).make_preferred(),
               map = fs::path(argv[2]),
               seed = std::string(argv[3]) == "profile"] {
    try {
      if (seed)
        profile(model, map);
      else
        preload(model, map);
    } catch (...) {
      notify("unavailable");
    }
    // End this owned instance if the Gateway disappears without sending Stop.
    while (std::getchar() != EOF) {
    }
    ExitProcess(0);
  }).detach();
  backends(bin.string().c_str());
  notify("backends_ready");
  argv[3] = argv[1];
  int result = run(argc - 3, argv + 3);
  ExitProcess(result);
}
