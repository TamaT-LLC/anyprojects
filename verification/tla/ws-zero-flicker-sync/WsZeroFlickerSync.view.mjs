export const title =
  "WebSocket ゼロフリッカー同期プロトコル (I1-I5 / ギャップ再購読 / stream.reset)";

export const colors = {
  初期接続: "blue",
  ストリーミング同期: "purple",
  切断とギャップ復旧: "orange",
  完了確定: "teal",
};

function textLen(tlaSeq) {
  if (!tlaSeq || typeof tlaSeq !== "object") {
    return 0;
  }
  return Object.keys(tlaSeq).length;
}

export function group(v) {
  if (v.connState === "disconnected" || v.connState === "resubscribing" || v.needBodyRepair) {
    return "切断とギャップ復旧";
  }
  if (v.srvMsg === "none") {
    return "初期接続";
  }
  if (v.srvMsg === "completed" && v.cliMsg === "completed") {
    return "完了確定";
  }
  return "ストリーミング同期";
}

export function state(v) {
  if (v.connState === "disconnected") {
    return v.srvMsg === "completed" ? "切断中 (サーバー完了済)" : "切断中";
  }
  if (v.connState === "resubscribing") {
    return v.srvMsg === "completed" ? "再購読待ち (snapshot復旧)" : "再購読待ち (stream.reset復旧)";
  }
  if (v.needBodyRepair) {
    return "完了後本文修復待ち";
  }
  if (v.srvMsg === "none") {
    return "購読済 (メッセージ未開始)";
  }
  if (v.srvMsg === "streaming") {
    if (v.cliMsg === "none") {
      return "開始Delta欠落 (ギャップ潜在)";
    }
    const cliLen = textLen(v.cliText);
    if (cliLen < v.srvLen) {
      return "配信中 (未フラッシュあり)";
    }
    return "配信中 (最新一致)";
  }
  if (v.cliMsg === "completed") {
    return "完了確定 (完全一致)";
  }
  return "完了通知待ち";
}

export function step(action, from, to) {
  switch (action) {
    case "ServerStartMessage":
      return "開始Delta送信 (I1)";
    case "ServerStartMessageDeltaDropped":
      return "開始Delta欠落";
    case "ServerAppendChunk":
      return "チャンク蓄積";
    case "ServerFlushStream":
      return to.connState === "resubscribing"
        ? "ストリームギャップ検知 (再購読)"
        : "Pullフラッシュ配信 (I2)";
    case "DeliverOverlapStream":
      return "重複/重畳チャンク冪等適用";
    case "DropStreamFrame":
      return "ストリーム欠落";
    case "ServerCompleteMessage":
      if (from.connState === "connected" && to.connState === "resubscribing") {
        return "prevSeqギャップ検知 (再購読)";
      }
      if (to.needBodyRepair) {
        return "完了長不一致 (body修復要求)";
      }
      return "末尾フラッシュ+完了確定 (I3)";
    case "ClientDisconnect":
      return "接続切断";
    case "ClientReconnect":
      return "再接続要求";
    case "ClientRouteHandoff":
      return `経路ハンドオフ (${to.routeKind})`;
    case "ServerHandleResubscribe":
      if (to.srvMsg === "completed") {
        return "snapshot復旧 (I5)";
      }
      if (to.srvMsg === "streaming") {
        return "stream.reset復旧";
      }
      return "初期購読復帰";
    case "ServerSendBodyRepair":
      return "本文修復応答 (body)";
    case "Done":
      return "完了維持";
    default:
      return action;
  }
}
