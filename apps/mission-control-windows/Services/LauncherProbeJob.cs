using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace GoatCitadel.MissionControl.Windows.Services;

internal static class LauncherProbeJob
{
    // Only status probes use this job. A launch command must be able to start the persistent gateway.
    internal static async Task<(int ExitCode, string Stdout, string Stderr)> RunAsync(
        ProcessStartInfo info, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        using var job = CreateJobObject(IntPtr.Zero, null);
        Check(!job.IsInvalid);
        var limits = new JobLimits { Basic = new BasicLimits { Flags = 0x2000 } }; // Kill on close.
        Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf<JobLimits>()));

        using var input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
        using var output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
        using var error = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
        using var process = Start(info, job, input, output, error);
        input.Dispose(); // The probe has no stdin.
        using var outputReader = new StreamReader(output);
        using var errorReader = new StreamReader(error);
        var stdout = outputReader.ReadToEndAsync();
        var stderr = errorReader.ReadToEndAsync();
        var completed = Task.WhenAll(process.WaitForExitAsync(), stdout, stderr);
        try
        {
            await completed.WaitAsync(cancellationToken);
            return (process.ExitCode, await stdout, await stderr);
        }
        catch (OperationCanceledException cancellation)
        {
            job.Dispose();
            await LauncherService.ObserveLauncherCleanupAsync(completed, cancellation);
            throw;
        }
    }

    private static Process Start(ProcessStartInfo info, SafeFileHandle job, params AnonymousPipeServerStream[] pipes)
    {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        Check(size != IntPtr.Zero);
        IntPtr attributes = Marshal.AllocHGlobal(size);
        IntPtr handleList = IntPtr.Zero;
        bool initialized = false;
        try
        {
            Check(InitializeProcThreadAttributeList(attributes, 2, 0, ref size));
            initialized = true;
            var handles = pipes.Select(pipe => pipe.ClientSafePipeHandle.DangerousGetHandle()).ToArray();
            handleList = Marshal.AllocHGlobal(4 * IntPtr.Size);
            Marshal.Copy(handles, 0, handleList, handles.Length);
            IntPtr jobList = IntPtr.Add(handleList, 3 * IntPtr.Size);
            Marshal.WriteIntPtr(jobList, job.DangerousGetHandle());
            // Make both the pipe allowlist and job membership effective at process creation.
            Check(UpdateProcThreadAttribute(attributes, 0, 0x20002, handleList, (nuint)(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            Check(UpdateProcThreadAttribute(attributes, 0, 0x2000d, jobList, (nuint)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
            var startup = new StartupInfoEx
            {
                Attributes = attributes,
                Startup = new StartupInfo
                {
                    Size = Marshal.SizeOf<StartupInfoEx>(),
                    Flags = 0x100,
                    Input = handles[0],
                    Output = handles[1],
                    Error = handles[2],
                },
            };
            return CreateProbe(info, ref startup, pipes);
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(handleList);
            Marshal.FreeHGlobal(attributes);
        }
    }

    private static Process CreateProbe(ProcessStartInfo info, ref StartupInfoEx startup, AnonymousPipeServerStream[] pipes)
    {
        var arguments = info.ArgumentList.Count == 0 ? info.Arguments : string.Join(" ", info.ArgumentList.Select(Quote));
        var line = new StringBuilder(Quote(info.FileName) + " " + arguments);
        var environment = string.Join("\0", info.Environment
            .OrderBy(entry => entry.Key, StringComparer.OrdinalIgnoreCase)
            .Select(entry => $"{entry.Key}={entry.Value}")) + "\0\0";
        IntPtr environmentBlock = Marshal.StringToHGlobalUni(environment);
        try
        {
            // No window, extended startup info, Unicode environment, suspended until .NET owns a process handle.
            Check(CreateProcess(null, line, IntPtr.Zero, IntPtr.Zero, true, 0x08080404, environmentBlock,
                info.WorkingDirectory, ref startup, out var child));
            using var nativeProcess = new SafeFileHandle(child.Process, ownsHandle: true);
            using var thread = new SafeFileHandle(child.Thread, ownsHandle: true);
            foreach (var pipe in pipes) pipe.DisposeLocalCopyOfClientHandle();
            var process = Process.GetProcessById(child.ProcessId);
            try
            {
                _ = process.Handle;
                Check(ResumeThread(thread) == 1);
                return process;
            }
            catch
            {
                process.Dispose();
                throw;
            }
        }
        finally
        {
            Marshal.FreeHGlobal(environmentBlock);
        }
    }

    private static string Quote(string value) =>
        "\"" + Regex.Replace(value, @"(\\*)(""|$)", "$1$1$2").Replace("\"", "\\\"") + "\"";

    private static void Check(bool succeeded)
    {
        if (!succeeded) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcessTime, PerJobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, Width, Height, BufferWidth, BufferHeight, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo Startup;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateJobObjectW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string? name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref JobLimits limits, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, nuint attribute, IntPtr value,
        nuint size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string? application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string cwd,
        ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(SafeFileHandle thread);
}
