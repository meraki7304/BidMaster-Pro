import { create } from 'zustand';

export type AssistantContextStage = 'interpret' | 'outline' | 'content' | 'other';

export interface AssistantLiveContext {
  projectId: string;
  stage: AssistantContextStage;
  hasInterpretResult: boolean;
  parsedDocCount: number;
  activeChapterId: string;
  activeChapterTitle: string;
  liveOutlineNodes: unknown[];
  liveChapterContent: string;
  selectedSubNodeIds: string[];
  chapterSupplement: string;
}

export interface AssistantContextState extends AssistantLiveContext {
  setAssistantContext: (patch: Partial<AssistantLiveContext>) => void;
  resetAssistantContext: () => void;
}

const INITIAL_ASSISTANT_CONTEXT: AssistantLiveContext = {
  projectId: '',
  stage: 'other',
  hasInterpretResult: false,
  parsedDocCount: 0,
  activeChapterId: '',
  activeChapterTitle: '',
  liveOutlineNodes: [],
  liveChapterContent: '',
  selectedSubNodeIds: [],
  chapterSupplement: '',
};

/**
 * 内存态活跃页面实时上下文 Store（严格不写 localStorage），
 * 供全局 FloatingAssistant 在各阶段实时对标当前大纲、章节正文与解读就绪态。
 */
export const useAssistantContextStore = create<AssistantContextState>((set) => ({
  ...INITIAL_ASSISTANT_CONTEXT,
  setAssistantContext: (patch) => set((state) => ({ ...state, ...patch })),
  resetAssistantContext: () => set({ ...INITIAL_ASSISTANT_CONTEXT }),
}));
