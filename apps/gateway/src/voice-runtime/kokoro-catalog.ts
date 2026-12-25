import path from "node:path";
import type { VoiceKokoroVoice } from "@goatcitadel/contracts";
import { resolveVoiceRuntimePaths } from "./paths.js";

/**
 * Kokoro, the realistic voices for spoken replies. Every file is pinned by address and SHA-256, computed from the
 * downloaded bytes and matched against npm's published integrity and Hugging Face's own hashes.
 *
 * Keep sherpa-onnx at 1.13.8. Its 2.x releases skip a word missing from their dictionary without making a sound, which
 * drops names; 1.13.8 works out every word with eSpeak NG.
 */
export const KOKORO_BUNDLE_ID = "sherpa-1.13.8-kokoro-1.0";

export interface KokoroFile {
  url: string;
  sha256: string;
  sizeBytes: number;
  /** Where it goes inside the installed folder. A program archive is unpacked into this folder instead. */
  path: string;
  /** Only for a program archive: the size of all it unpacks to, so a file that later goes missing is noticed. */
  unpackedBytes?: number;
}

const NPM = "https://registry.npmjs.org";
const MODEL =
  "https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_0/resolve/f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b";

function modelFile(name: string, sizeBytes: number, sha256: string): KokoroFile {
  return { url: `${MODEL}/${name}`, sha256, sizeBytes, path: `model/${name}` };
}

/** Small files come first, so a blocked download fails early. */
export const KOKORO_FILES: readonly KokoroFile[] = [
  {
    url: `${NPM}/sherpa-onnx-node/-/sherpa-onnx-node-1.13.8.tgz`,
    sha256: "db2a7b8b18d950b6e9ca5c1c919afec33fd3dd2bfef1aade0bea5a9fe7a1f0f1",
    sizeBytes: 11_954,
    path: "node_modules/sherpa-onnx-node",
    unpackedBytes: 61_221,
  },
  {
    url: `${NPM}/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-1.13.8.tgz`,
    sha256: "fe522f02a5c113c2567a43982107ef41ae517f9a431931e90731e7e4d4341073",
    sizeBytes: 8_894_875,
    path: "node_modules/sherpa-onnx-win-x64",
    unpackedBytes: 23_453_246,
  },
  modelFile("LICENSE", 11_358, "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"),
  modelFile("tokens.txt", 687, "6ebb6bb288f20f3ae8d004d3c2ca27697da27c037d75e81a60e2a6a663f95425"),
  modelFile("espeak-ng-data/en_dict", 166_944, "71bd330ba8a2e3e8076e631508208ef49449d6147c17b7bd2b4b1e1468292e35"),
  modelFile("espeak-ng-data/intonations", 2_040, "3f8af65fd3eda9759a10f021d61361c120871f463515229c925995c7f90918cc"),
  modelFile("espeak-ng-data/lang/gmw/en", 140, "4605d5330801de3641c6e366d15f129ea1f5ffbce8722642aba01ace07ab9c83"),
  modelFile(
    "espeak-ng-data/lang/gmw/en-GB-x-rp",
    249,
    "d0625af7f58561b1b8cf96fd7f93eee6553bcb3eadb9020ae0757bf96e5115e5",
  ),
  modelFile("espeak-ng-data/lang/gmw/en-US", 257, "41534c2a22df5dd4f1052ff9e1a33a3ea7bff5a26b5c02bdad5ba8ddb7524704"),
  modelFile("espeak-ng-data/phondata", 550_424, "4e0288957874029a8c3c9f41a8f517ad4bf18127046decbdd4b9d1d6807ce3a3"),
  modelFile("espeak-ng-data/phonindex", 39_074, "3ca7b8fa3b42624e4b0f152707e7a39245fce569aa99ea47c055d9e622fcf0c4"),
  modelFile("espeak-ng-data/phontab", 55_796, "886f3fa402cb0ba73d483aa8ad000af47a6b7cc06293c75a97913fba68a530f6"),
  modelFile("voices.bin", 28_200_960, "1c5a5b983d3d50d8586d437a51f3faa2da7919ce76a013c081e65671a3447c29"),
  modelFile("model.onnx", 325_560_556, "b40f62b166ac8164b0627ef48a0b358eda0985e272fb03ef5252e7206305da11"),
];

export const KOKORO_DOWNLOAD_BYTES = KOKORO_FILES.reduce((total, file) => total + file.sizeBytes, 0);

/** Shown in this order; the first dozen are the featured ones. The two top-rated grades are from Kokoro's own list. */
const FEATURED =
  "af_heart af_bella af_nicole bf_emma af_aoede af_kore af_sarah am_fenrir am_michael am_puck bm_fable bm_george";
const MORE =
  "af_alloy af_nova bf_isabella af_sky af_jessica af_river bf_alice bf_lily bm_lewis am_echo am_eric am_liam am_onyx bm_daniel am_santa am_adam";
const TOP_RATED = new Set(["af_heart", "af_bella"]);

function toVoice(id: string, featured: boolean): VoiceKokoroVoice {
  return {
    id,
    name: `${id.charAt(3).toUpperCase()}${id.slice(4)}`,
    accent: id.startsWith("b") ? "British" : "American",
    group: id.charAt(1) === "f" ? "women" : "men",
    ...(featured ? { featured: true as const } : {}),
    ...(TOP_RATED.has(id) ? { topRated: true as const } : {}),
  };
}

export const KOKORO_VOICES: readonly VoiceKokoroVoice[] = [
  ...FEATURED.split(" ").map((id) => toVoice(id, true)),
  ...MORE.split(" ").map((id) => toVoice(id, false)),
];

/** The model numbers its voices alphabetically, and its English ones come first. */
const SPEAKER_ORDER = KOKORO_VOICES.map((voice) => voice.id).sort();

export function getKokoroVoice(voiceId: string): VoiceKokoroVoice | undefined {
  return KOKORO_VOICES.find((voice) => voice.id === voiceId);
}

export interface KokoroSpeaker {
  speakerId: number;
  /** The eSpeak NG voice that works out pronunciation. */
  lang: "en-us" | "en-gb-x-rp";
}

export function kokoroSpeaker(voiceId: string): KokoroSpeaker {
  const speakerId = SPEAKER_ORDER.indexOf(voiceId);
  if (speakerId < 0) throw new Error(`Unknown Kokoro voice: ${voiceId}`);
  return { speakerId, lang: getKokoroVoice(voiceId)?.accent === "British" ? "en-gb-x-rp" : "en-us" };
}

/** Windows on Intel and AMD only, until someone has heard it work elsewhere. */
export function isKokoroSupported(platform: NodeJS.Platform = process.platform, arch: string = process.arch): boolean {
  return platform === "win32" && arch === "x64";
}

export function kokoroRootDir(): string {
  return path.join(resolveVoiceRuntimePaths().voiceDir, "kokoro");
}

export function kokoroInstallDir(): string {
  return path.join(kokoroRootDir(), KOKORO_BUNDLE_ID);
}
