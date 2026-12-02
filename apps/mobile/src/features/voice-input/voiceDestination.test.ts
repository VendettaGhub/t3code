import { EnvironmentId } from "@t3tools/contracts";
import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  chooseVoiceDestination,
  pendingCloudVoiceChoice,
  voiceGrantAtom,
  voiceRouteAtom,
} from "./voiceDestination";
import { readVoiceGrant } from "./voiceGrantStorage";

const mocks = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string | null>>(async () => null),
  write: vi.fn(),
  markerRead: vi.fn<() => string>(),
  markerWrite: vi.fn<(id: string) => void>(),
  probe: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
  deviceLocales: ["de-DE"],
}));
vi.mock("gt-react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react-native")>()),
  getNativeLocales: () => mocks.deviceLocales,
}));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ decodeRecording: async () => new Uint8Array([0, 0]) }),
}));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
vi.mock("expo-file-system", () => ({
  Paths: { document: "file:///app/" },
  File: class {
    textSync = mocks.markerRead;
    writeSync = mocks.markerWrite;
    write(id: string) {
      return Promise.resolve().then(() => mocks.markerWrite(id));
    }
  },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: mocks.read,
  setItem: mocks.write,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
}));
vi.mock("../../lib/uuid", () => {
  let nextGrant = 0;
  return { uuidv4: () => `test-grant-${++nextGrant}` };
});
vi.mock("../../lib/protectedData", () => ({ whenProtectedDataAvailable: async () => {} }));
vi.mock("../../connection/runtime", async () => ({
  connectionAtomRuntime: Atom.runtime((await import("effect/http")).FetchHttpClient.layer),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: Atom.family((id: string) => {
      mocks.probe(id);
      return Atom.make({
        connection: { phase: id === "offline" ? "offline" : "connected" },
        serverConfig: {
          environment: {
            capabilities: { voiceTranscription: true, cloudVoiceTranscription: true },
          },
        },
      });
    }),
  },
}));
vi.mock("../../state/session", async () => {
  const Option = await import("effect/Option");
  return {
    environmentSession: {
      preparedConnectionValueAtom: Atom.family((environmentId: string) =>
        Atom.make(
          Option.some({
            environmentId,
            httpBaseUrl: `https://${environmentId}.test`,
            httpAuthorization: { _tag: "Bearer", token: "fixture" },
          }),
        ),
      ),
      sessionStateAtom: Atom.family((_id: string) => Atom.make(true)),
    },
    sessionHasScope: () => true,
  };
});

it.each(["secure store", "marker"])(
  "revokes across restarts when writing the %s fails",
  async (failedStore) => {
    let saved: string | null = null;
    let marker = "";
    mocks.read.mockImplementation(async () => saved);
    mocks.write.mockImplementation((_key: string, value: string) => {
      saved = value;
    });
    mocks.markerRead.mockImplementation(() => marker);
    mocks.markerWrite.mockImplementation((id) => {
      marker = id;
    });
    const host = EnvironmentId.make("my-server");
    try {
      chooseVoiceDestination(host);
      expect(marker).toBe(appAtomRegistry.get(voiceGrantAtom)?.id);
      expect((await readVoiceGrant())?.destination.environmentId).toBe(host);
      mocks.markerRead.mockReturnValueOnce("");
      expect(await readVoiceGrant()).toBeNull();
      const old = { saved, marker };
      const failedWrite = failedStore === "secure store" ? mocks.write : mocks.markerWrite;
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      chooseVoiceDestination(null);
      expect(failedStore === "secure store" ? saved : marker).toBe(
        failedStore === "secure store" ? old.saved : old.marker,
      );
      expect(await readVoiceGrant()).toBeNull();
      chooseVoiceDestination(host);
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      expect(() => chooseVoiceDestination(EnvironmentId.make("other-host"))).toThrow();
      expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
      expect(await readVoiceGrant()).toBeNull();
    } finally {
      mocks.read.mockReset();
      mocks.write.mockReset();
      mocks.markerRead.mockReset();
      mocks.markerWrite.mockReset();
      appAtomRegistry.reset();
    }
  },
);

it("keeps local as the default and never reuses consent for an offline or reselected host", async () => {
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  try {
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    expect(mocks.probe).not.toHaveBeenCalled();
    chooseVoiceDestination(EnvironmentId.make("offline"));
    expect(appAtomRegistry.get(voiceRouteAtom)).toEqual({ transcriber: null });
    const host = EnvironmentId.make("my-server");
    chooseVoiceDestination(host);
    const first = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    expect(first).toBeTruthy();
    chooseVoiceDestination(null);
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    chooseVoiceDestination(host);
    const current = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    await expect(first!.prepare({ signal: new AbortController().signal })).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
    mocks.fetch
      .mockResolvedValueOnce(speechStatus({ languages: ["en"] }))
      .mockResolvedValueOnce(speechStatus({ languages: ["en"] }))
      .mockResolvedValueOnce(Response.json({ text: "hello" }));
    const options = { signal: new AbortController().signal };
    const recording = await current!.prepare(options);
    await expect(recording.transcribe("file:///voice.m4a", options)).resolves.toBe("hello");
    expect(mocks.fetch.mock.calls.map(([url, init]) => [String(url), init?.redirect])).toEqual([
      ["https://my-server.test/api/voice/status", "error"],
      ["https://my-server.test/api/voice/status", "error"],
      ["https://my-server.test/api/voice/transcribe", "error"],
    ]);
    chooseVoiceDestination(host, "openai");
    const cloud = appAtomRegistry.get(voiceRouteAtom)!.transcriber!;
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: false, xai: true }));
    const missingKey = await cloud.prepare(options);
    await expect(missingKey.start?.("file:///voice.m4a", options)).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Add your OpenAI API key"),
    });
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: true, xai: true }));
    const recorded = await cloud.prepare(options);
    chooseVoiceDestination(host, "xai");
    await expect(recorded.transcribe("file:///voice.m4a", options)).rejects.toThrow(
      "Your transcription choice changed.",
    );
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true }))
      .mockResolvedValueOnce(Response.json({ text: "cloud" }));
    const next = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await expect(next.transcribe("file:///voice.m4a", options)).resolves.toBe("cloud");
    mocks.fetch.mockResolvedValueOnce(
      Response.json(
        {
          _tag: "CloudSpeechError",
          provider: "xai",
          reason: "rejected-key",
        },
        { status: 422 },
      ),
    );
    await expect(next.transcribe("file:///voice.m4a", options)).rejects.toMatchObject({
      _tag: "VoiceTranscriptionError",
      code: "transcription-failed",
      message: expect.stringContaining("rejected this API key"),
    });
    expect(mocks.fetch.mock.calls.slice(3).map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/xai/transcribe",
      "/api/voice/cloud/xai/transcribe",
    ]);
    // OpenRouter without a model is no destination; with one, the exact id travels with the audio.
    chooseVoiceDestination(host, "openrouter");
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    chooseVoiceDestination(host, "openrouter", "acme/transcribe-1");
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true, openrouter: true }))
      .mockResolvedValueOnce(Response.json({ text: "routed" }));
    const routed = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await expect(routed.transcribe("file:///voice.m4a", options)).resolves.toBe("routed");
    const upload = new URL(String(mocks.fetch.mock.lastCall![0]));
    expect(upload.pathname).toBe("/api/voice/cloud/openrouter/transcribe");
    expect(upload.searchParams.get("model")).toBe("acme/transcribe-1");
    const failWrite = () => {
      throw new Error("Device storage is unavailable");
    };
    mocks.markerWrite.mockImplementationOnce(failWrite);
    mocks.write.mockImplementationOnce(failWrite);
    expect(() => chooseVoiceDestination(null)).toThrow("Device storage is unavailable");
    expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
    await expect(current!.prepare(options)).rejects.toThrow("Your transcription choice changed.");
  } finally {
    unmount();
    appAtomRegistry.reset();
  }
});

type ModelStatus = { readonly detection?: boolean; readonly languages: string[] };
const speechStatus = ({ detection, languages }: ModelStatus) =>
  Response.json({
    supported: true,
    state: "ready",
    modelId: "fixture",
    model: "Fixture",
    size: 1,
    supportsStreaming: false,
    supportsTranslation: false,
    ...(detection === undefined ? {} : { supportsLanguageDetection: detection }),
    languages,
    acceleration: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [],
    benchmarkTier: "cpu",
  });
const canary = { detection: false, languages: ["en", "de"] };

it.each<{ name: string; models: ModelStatus[]; speechLanguage: string; locale: string }>([
  { name: "a model without detection", models: [canary], speechLanguage: "de", locale: "de" },
  {
    name: "a model with detection",
    models: [{ detection: true, languages: ["en", "de"] }],
    speechLanguage: "auto",
    locale: "auto",
  },
  {
    name: "a model that does not report detection",
    models: [{ languages: ["en", "de"] }],
    speechLanguage: "auto",
    locale: "en",
  },
  {
    name: "a model without the device language",
    models: [{ detection: false, languages: ["en", "fr"] }],
    speechLanguage: "auto",
    locale: "en",
  },
  {
    name: "a single-language model",
    models: [{ detection: false, languages: ["de"] }],
    speechLanguage: "auto",
    locale: "de",
  },
  {
    name: "a switch to a detecting model while recording",
    models: [canary, { detection: true, languages: ["en", "de"] }],
    speechLanguage: "auto",
    locale: "auto",
  },
  {
    name: "a switch away from a detecting model while recording",
    models: [{ detection: true, languages: ["en", "de"] }, canary],
    speechLanguage: "de",
    locale: "de",
  },
])("asks $name for $speechLanguage", async ({ models, speechLanguage, locale }) => {
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  try {
    chooseVoiceDestination(EnvironmentId.make("my-server"));
    const statuses = [...models];
    mocks.fetch.mockImplementation(async (url) =>
      String(url).endsWith("/api/voice/status")
        ? speechStatus(statuses.length > 1 ? statuses.shift()! : statuses[0]!)
        : Response.json({ text: "Hallo" }),
    );
    const options = { signal: new AbortController().signal };
    const recording = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await recording.transcribe("file:///voice.m4a", options);
    const body = new Uint8Array(mocks.fetch.mock.lastCall![1]!.body as ArrayBuffer);
    expect(decodeSpeechPcmRequest(body).options.speechLanguage).toBe(speechLanguage);
    expect(recording.locale).toBe(locale);
  } finally {
    unmount();
    mocks.fetch.mockReset();
    appAtomRegistry.reset();
  }
});

it.each([
  { name: "fails", check: async () => new Response("Bad Gateway", { status: 502 }) },
  { name: "hangs", check: () => new Promise<Response>(() => {}) },
])(
  "still uploads a finished recording in auto when the model check before it $name",
  async ({ check }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const unmount = appAtomRegistry.mount(voiceRouteAtom);
    try {
      chooseVoiceDestination(EnvironmentId.make("my-server"));
      let checks = 0;
      mocks.fetch.mockImplementation(async (url) =>
        !String(url).endsWith("/api/voice/status")
          ? Response.json({ text: "Hallo" })
          : ++checks === 1
            ? speechStatus(canary)
            : check(),
      );
      const options = { signal: new AbortController().signal };
      const recording = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
      await recording.start?.("file:///voice.m4a", options);
      expect(recording.locale).toBe("de");
      const transcript = recording.transcribe("file:///voice.m4a", options);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(transcript).resolves.toBe("Hallo");
      const body = new Uint8Array(mocks.fetch.mock.lastCall![1]!.body as ArrayBuffer);
      expect(decodeSpeechPcmRequest(body).options.speechLanguage).toBe("auto");
      expect(recording.locale).toBe("auto");
    } finally {
      vi.useRealTimers();
      unmount();
      mocks.fetch.mockReset();
      appAtomRegistry.reset();
    }
  },
);

it("a late cloud key save cannot override a newer destination choice", () => {
  const host = EnvironmentId.make("my-server");
  try {
    chooseVoiceDestination(null);
    const first = pendingCloudVoiceChoice(host, "openai");
    chooseVoiceDestination(null);
    first();
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    expect(JSON.parse(mocks.write.mock.lastCall![1])).toBeNull();

    const older = pendingCloudVoiceChoice(host, "openai");
    const newer = pendingCloudVoiceChoice(host, "xai");
    older();
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    newer();
    const grant = appAtomRegistry.get(voiceGrantAtom);
    older();
    expect(appAtomRegistry.get(voiceGrantAtom)).toBe(grant);
    expect(grant?.destination).toEqual({ kind: "cloud", environmentId: host, provider: "xai" });
  } finally {
    appAtomRegistry.reset();
  }
});
