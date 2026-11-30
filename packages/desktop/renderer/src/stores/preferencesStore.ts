import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type DefaultGenMode = 'A' | 'B' | 'C' | 'D';

export interface RuntimePreferences {
  batchChapterConcurrency: number;
  pipelineConcurrency: number;
  defaultGenMode: DefaultGenMode;
  defaultApplyRevisionHistory: boolean;
  defaultEnableIllustration: boolean;
  defaultIllustrationSize: string;
  defaultRemoveWatermark: boolean;
  defaultNewsLookbackHours: number;
  defaultNewsMaxPages: number;
  defaultAiPickThreshold: number;
  defaultSemanticThreshold: number;
}

export interface PreferencesState extends RuntimePreferences {
  updatedAt: number;
  updatePreferences: (patch: Partial<RuntimePreferences>) => void;
  resetPreferences: () => void;
}

const PREFERENCES_STORAGE_KEY = 'bidmaster-runtime-prefs';
const LEGACY_BATCH_CONCURRENCY_KEY = 'bidmaster_batch_concurrency';
const LEGACY_ILLUSTRATION_PREFS_KEY = 'bidmaster_ai_illustration_prefs';

const VALID_GEN_MODES = new Set<DefaultGenMode>(['A', 'B', 'C', 'D']);

export const DEFAULT_RUNTIME_PREFERENCES: RuntimePreferences = {
  batchChapterConcurrency: 3,
  pipelineConcurrency: 3,
  defaultGenMode: 'A',
  defaultApplyRevisionHistory: true,
  defaultEnableIllustration: false,
  defaultIllustrationSize: 'landscape_16_9',
  defaultRemoveWatermark: true,
  defaultNewsLookbackHours: 72,
  defaultNewsMaxPages: 2,
  defaultAiPickThreshold: 65,
  defaultSemanticThreshold: 0.65,
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function clampThresholdDecimal(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(0.3, Math.min(0.95, num));
  return Math.round(clamped * 100) / 100;
}

function normalizeGenMode(value: unknown, fallback: DefaultGenMode): DefaultGenMode {
  if (typeof value === 'string' && VALID_GEN_MODES.has(value as DefaultGenMode)) {
    return value as DefaultGenMode;
  }
  return fallback;
}

function normalizePreferencesPatch(
  current: RuntimePreferences,
  patch: Partial<RuntimePreferences>,
): RuntimePreferences {
  const next: RuntimePreferences = { ...current };

  if (patch.batchChapterConcurrency !== undefined) {
    next.batchChapterConcurrency = clampInt(
      patch.batchChapterConcurrency,
      1,
      5,
      current.batchChapterConcurrency,
    );
  }
  if (patch.pipelineConcurrency !== undefined) {
    next.pipelineConcurrency = clampInt(
      patch.pipelineConcurrency,
      1,
      5,
      current.pipelineConcurrency,
    );
  }
  if (patch.defaultGenMode !== undefined) {
    next.defaultGenMode = normalizeGenMode(patch.defaultGenMode, current.defaultGenMode);
  }
  if (typeof patch.defaultApplyRevisionHistory === 'boolean') {
    next.defaultApplyRevisionHistory = patch.defaultApplyRevisionHistory;
  }
  if (typeof patch.defaultEnableIllustration === 'boolean') {
    next.defaultEnableIllustration = patch.defaultEnableIllustration;
  }
  if (typeof patch.defaultIllustrationSize === 'string' && patch.defaultIllustrationSize.trim()) {
    next.defaultIllustrationSize = patch.defaultIllustrationSize.trim();
  }
  if (typeof patch.defaultRemoveWatermark === 'boolean') {
    next.defaultRemoveWatermark = patch.defaultRemoveWatermark;
  }
  if (patch.defaultNewsLookbackHours !== undefined) {
    next.defaultNewsLookbackHours = clampInt(
      patch.defaultNewsLookbackHours,
      1,
      720,
      current.defaultNewsLookbackHours,
    );
  }
  if (patch.defaultNewsMaxPages !== undefined) {
    next.defaultNewsMaxPages = clampInt(
      patch.defaultNewsMaxPages,
      1,
      5,
      current.defaultNewsMaxPages,
    );
  }

  if (patch.defaultAiPickThreshold !== undefined) {
    const score = clampInt(patch.defaultAiPickThreshold, 30, 95, current.defaultAiPickThreshold);
    next.defaultAiPickThreshold = score;
    if (patch.defaultSemanticThreshold === undefined) {
      next.defaultSemanticThreshold = Math.round(score) / 100;
    }
  }
  if (patch.defaultSemanticThreshold !== undefined) {
    const decimal = clampThresholdDecimal(
      patch.defaultSemanticThreshold,
      current.defaultSemanticThreshold,
    );
    next.defaultSemanticThreshold = decimal;
    if (patch.defaultAiPickThreshold === undefined) {
      next.defaultAiPickThreshold = Math.round(decimal * 100);
    }
  }

  return next;
}

function readMigratedInitialPreferences(): RuntimePreferences {
  const initial: RuntimePreferences = { ...DEFAULT_RUNTIME_PREFERENCES };
  if (typeof window === 'undefined') {
    return initial;
  }

  try {
    // 若新版存储已存在，则交由 persist 自动恢复，仅在首次迁移时读取旧键
    if (window.localStorage.getItem(PREFERENCES_STORAGE_KEY)) {
      return initial;
    }

    const rawBatch = window.localStorage.getItem(LEGACY_BATCH_CONCURRENCY_KEY);
    if (rawBatch !== null) {
      const parsed = Number.parseInt(rawBatch, 10);
      if (Number.isFinite(parsed)) {
        initial.batchChapterConcurrency = clampInt(
          parsed,
          1,
          5,
          DEFAULT_RUNTIME_PREFERENCES.batchChapterConcurrency,
        );
      }
    }

    const rawIllustration = window.localStorage.getItem(LEGACY_ILLUSTRATION_PREFS_KEY);
    if (rawIllustration) {
      const parsed = JSON.parse(rawIllustration) as {
        enableIllustration?: unknown;
        imageSize?: unknown;
        removeWatermark?: unknown;
      };
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.enableIllustration === 'boolean') {
          initial.defaultEnableIllustration = parsed.enableIllustration;
        }
        if (typeof parsed.imageSize === 'string' && parsed.imageSize.trim()) {
          initial.defaultIllustrationSize = parsed.imageSize.trim();
        }
        if (typeof parsed.removeWatermark === 'boolean') {
          initial.defaultRemoveWatermark = parsed.removeWatermark;
        }
      }
    }
  } catch {
    // 忽略受限环境或损坏的旧本地存储数据
  }

  return initial;
}

const initialPreferences = readMigratedInitialPreferences();

export const usePreferencesStore = create<PreferencesState>()(
  persist(
    (set) => ({
      ...initialPreferences,
      updatedAt: 0,
      updatePreferences: (patch) =>
        set((state) => ({
          ...normalizePreferencesPatch(state, patch),
          updatedAt: Date.now(),
        })),
      resetPreferences: () =>
        set({
          ...DEFAULT_RUNTIME_PREFERENCES,
          updatedAt: Date.now(),
        }),
    }),
    {
      name: PREFERENCES_STORAGE_KEY,
      partialize: (state) => ({
        batchChapterConcurrency: state.batchChapterConcurrency,
        pipelineConcurrency: state.pipelineConcurrency,
        defaultGenMode: state.defaultGenMode,
        defaultApplyRevisionHistory: state.defaultApplyRevisionHistory,
        defaultEnableIllustration: state.defaultEnableIllustration,
        defaultIllustrationSize: state.defaultIllustrationSize,
        defaultRemoveWatermark: state.defaultRemoveWatermark,
        defaultNewsLookbackHours: state.defaultNewsLookbackHours,
        defaultNewsMaxPages: state.defaultNewsMaxPages,
        defaultAiPickThreshold: state.defaultAiPickThreshold,
        defaultSemanticThreshold: state.defaultSemanticThreshold,
        updatedAt: state.updatedAt,
      }),
    },
  ),
);
