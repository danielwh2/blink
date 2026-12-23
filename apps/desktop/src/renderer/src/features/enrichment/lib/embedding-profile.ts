export type EmbeddingProfile = "text-only" | "text-image" | "text-audio";

export interface LoadedEmbeddingProfile {
  profile: EmbeddingProfile;
  dispose(): Promise<void>;
}

export interface EmbeddingProfileCache<T extends LoadedEmbeddingProfile> {
  use<R>(profile: EmbeddingProfile, run: (loaded: T) => Promise<R>): Promise<R>;
  dispose(): Promise<void>;
}

function satisfiesProfile(
  loaded: EmbeddingProfile,
  requested: EmbeddingProfile,
): boolean {
  if (requested === "text-only") return true;
  return loaded !== "text-only";
}

export function createEmbeddingProfileCache<T extends LoadedEmbeddingProfile>(
  load: (profile: EmbeddingProfile) => Promise<T>,
): EmbeddingProfileCache<T> {
  let loaded: T | null = null;
  let transition = Promise.resolve();

  return {
    use(profile, run) {
      const operation = transition.then(async () => {
        /** A text-only bundle skips vision/audio weights; upgrade in place if a media task arrives. */
        if (loaded && !satisfiesProfile(loaded.profile, profile)) {
          const previous = loaded;
          loaded = null;
          await previous.dispose();
        }
        if (!loaded) {
          loaded = await load(profile);
        }
        return run(loaded);
      });
      transition = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    },
    dispose() {
      const done = transition.then(async () => {
        if (loaded) await loaded.dispose();
        loaded = null;
      });
      transition = done.then(
        () => undefined,
        () => undefined,
      );
      return done;
    },
  };
}
