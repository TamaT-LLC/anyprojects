export interface FiledChat {
  readonly threadId: string;
  readonly projectId: string;
  readonly userId: string;
  readonly assistantId: string;
  confirmed: boolean;
}

export function firstChatStep(
  filed: FiledChat | undefined,
  page: {
    hasActiveProject: boolean;
    composingChat: boolean;
    soloChat: boolean;
    filedChatMatches: boolean;
  },
) {
  if (!filed) {
    return !page.hasActiveProject && (page.composingChat || page.soloChat) ? "start" : "explore";
  }
  // 移動先のプロジェクトが先に描画されることがある。全 ID の一致を一度観測するまで待つ。
  if (page.filedChatMatches) filed.confirmed = true;
  return filed.confirmed ? "explore" : "wait";
}
