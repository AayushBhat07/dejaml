import { wheelMachine, type ContainerPlatform, type PlatformSpec, type PythonVersion } from "@dejaml/contracts";
import type { ContainerRuntime } from "@dejaml/lab-manager";

import { PrepError } from "./errors.js";
import type { PrepContainerIdentity } from "./identity.js";
import {
  dockerEnginePlatform,
  imageMatchesPin,
  parsePinnedReference,
  platformDigestFor,
  reportsOtherPlatformManifest,
  type PinnedReference,
  type PrepImage,
  type PrepImageProvider,
} from "./image.js";
import type { PrepPolicy } from "./policy.js";
import type { PrepImageIdentity } from "./prep-types.js";
import { pipCrossTargetArgs, sameContainerPlatform } from "./target.js";
import { checkAborted, hardeningArgs, topologyLabels, type CallSignals, type Topology } from "./topology.js";

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

/** Picks the verified image and how it resolves for the target platform: natively, emulated, or cross. */
export class ResolverSelector {
  readonly #runtime: ContainerRuntime;
  readonly #images: PrepImageProvider;
  readonly #policy: PrepPolicy;
  readonly #identity: PrepContainerIdentity;
  #enginePlatform: ContainerPlatform | null | undefined;
  readonly #emulation = new Map<ContainerPlatform, boolean>();

  constructor(options: {
    runtime: ContainerRuntime;
    images: PrepImageProvider;
    policy: PrepPolicy;
    identity: PrepContainerIdentity;
    enginePlatform: ContainerPlatform | undefined;
  }) {
    this.#runtime = options.runtime;
    this.#images = options.images;
    this.#policy = options.policy;
    this.#identity = options.identity;
    this.#enginePlatform = options.enginePlatform;
  }

  async #enginePlatformOf(signals: CallSignals): Promise<ContainerPlatform | null> {
    if (this.#enginePlatform === undefined) this.#enginePlatform = await dockerEnginePlatform(this.#runtime, signals.signal);
    return this.#enginePlatform;
  }

  async #ensureImage(
    pinned: PinnedReference,
    version: PythonVersion,
    platform: ContainerPlatform,
    signals: CallSignals,
  ): Promise<PrepImageIdentity> {
    // Refuses a known manifest of another platform before any provider (or pull) is involved.
    const platformDigest = platformDigestFor(pinned, platform);
    let found: PrepImage;
    try {
      found = await this.#images.ensure(
        {
          key: `prep-python-${version}-${platform.replace("/", "-")}`,
          reference: pinned.reference,
          platform,
          ...(this.#policy.expectedImageIds[version] ? { expectedImageId: this.#policy.expectedImageIds[version] } : {}),
          pull: this.#policy.pullImages,
        },
        signals.signal,
      );
    } catch (error) {
      checkAborted(signals);
      if (error instanceof PrepError) throw error;
      // ImageReadiness (lab manager) errors carry a code; map them to the preparation vocabulary.
      const code = errorCode(error);
      const detail = (error as { detail?: unknown }).detail;
      const message =
        (error instanceof Error ? error.message : String(error)) +
        (typeof detail === "string" && detail.trim() ? ` [${detail.trim().slice(-300)}]` : "");
      if (code === "platform_mismatch") throw new PrepError("platform_mismatch", message);
      throw new PrepError(
        "image_unavailable",
        `preparation image for Python ${version} on ${platform} is not ready (${code ?? "error"}): ${message}`,
      );
    }
    checkAborted(signals);
    if (!/^sha256:[a-f0-9]{64}$/u.test(found.imageId)) throw new PrepError("runtime_error", "unexpected image ID format");
    if (!sameContainerPlatform(found.platform, platform)) {
      throw new PrepError("platform_mismatch", `preparation image ${pinned.reference} is ${found.platform}, not ${platform}`);
    }
    const otherManifest = reportsOtherPlatformManifest(pinned, platform, found.imageId);
    if (otherManifest) {
      throw new PrepError(
        "platform_mismatch",
        `preparation image ${pinned.reference} resolved to the ${otherManifest} manifest, not ${platform}`,
      );
    }
    if (!imageMatchesPin(found, pinned)) {
      throw new PrepError("image_mismatch", `the local image for ${pinned.reference} does not carry the pinned digest ${pinned.digest}`);
    }
    const expected = this.#policy.expectedImageIds[version];
    if (expected && found.imageId !== expected) {
      throw new PrepError("image_mismatch", `preparation image ID ${found.imageId} does not match the expected ${expected}`);
    }
    return {
      reference: pinned.reference,
      digestReference: pinned.digestReference,
      digest: pinned.digest,
      platformDigest,
      imageId: found.imageId,
      repoDigests: found.repoDigests,
      platform,
      pythonVersion: version,
    };
  }

  /** Whether the engine can run `platform` (natively or through binfmt emulation), probed once per platform. */
  async #canExecute(topology: Topology, image: PrepImageIdentity, platform: PlatformSpec, signals: CallSignals): Promise<boolean> {
    const known = this.#emulation.get(platform.containerPlatform);
    if (known !== undefined) return known;
    const name = `${topology.network}-arch`;
    topology.containers.push(name);
    const result = await this.#runtime.docker(
      [
        "run",
        "--rm",
        "--name",
        name,
        "--pull",
        "never",
        ...topologyLabels(topology),
        "--platform",
        platform.containerPlatform,
        "--network",
        "none",
        ...hardeningArgs(this.#identity),
        "--pids-limit",
        "32",
        "--memory",
        "256m",
        "--memory-swap",
        "256m",
        "--entrypoint",
        "python",
        image.digestReference,
        "-I",
        "-c",
        "import platform, sys; print(platform.machine(), '%d.%d' % sys.version_info[:2])",
      ],
      { signal: signals.signal, maxOutputBytes: 4096 },
    );
    checkAborted(signals);
    const ok = result.exitCode === 0 && result.stdout.text.trim() === `${wheelMachine(platform.architecture)} ${platform.python.version}`;
    this.#emulation.set(platform.containerPlatform, ok);
    return ok;
  }

  async select(topology: Topology, platform: PlatformSpec, signals: CallSignals): Promise<void> {
    const version = platform.python.version;
    const configured = this.#policy.images[version];
    if (!configured) {
      throw new PrepError("image_unavailable", `no preparation image is configured for Python ${version}; set DEJAML_PREP_IMAGES`);
    }
    const pinned = parsePinnedReference(configured);
    const engine = await this.#enginePlatformOf(signals);
    const target = platform.containerPlatform;
    if (engine === target) {
      topology.image = await this.#ensureImage(pinned, version, target, signals);
      topology.resolver = { mode: "native", enginePlatform: engine, targetPlatform: target, targetArgs: [] };
      return;
    }
    let targetImage: PrepImageIdentity | null = null;
    try {
      targetImage = await this.#ensureImage(pinned, version, target, signals);
    } catch (error) {
      if (!(error instanceof PrepError) || (error.code !== "image_unavailable" && error.code !== "platform_mismatch")) throw error;
      if (this.#policy.resolverMode === "native") throw error;
    }
    if (targetImage && (await this.#canExecute(topology, targetImage, platform, signals))) {
      topology.image = targetImage;
      topology.resolver = { mode: "emulated", enginePlatform: engine, targetPlatform: target, targetArgs: [] };
      return;
    }
    if (this.#policy.resolverMode === "native") {
      throw new PrepError(
        "platform_mismatch",
        `the Docker engine (${engine ?? "unknown"}) cannot execute ${target} and the policy requires native resolution`,
      );
    }
    if (!engine) throw new PrepError("platform_mismatch", "the Docker engine's platform is not linux/amd64 or linux/arm64");
    // Cross resolution: the same Python on the engine's platform, pip told exactly which platform to target.
    topology.image = await this.#ensureImage(pinned, version, engine, signals);
    topology.resolver = { mode: "cross", enginePlatform: engine, targetPlatform: target, targetArgs: pipCrossTargetArgs(platform) };
  }
}
