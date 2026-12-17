import {
  Bot,
  Check,
  CircleCheck,
  GitBranch,
  ListChecks,
  ScanSearch,
  Smartphone,
  Sparkles,
  Workflow,
} from "lucide";
import { createSignal, For, onMount, Show } from "solid-js";
import "../tour.css";
import { Icon } from "./Icon.js";

function Team() {
  return (
    <div class="tour-team">
      <div>
        <Icon name={Workflow} size={18} />
        Coordinator
      </div>
      <div class="tour-branches" />
      <div class="tour-columns">
        <For each={["調査", "実装", "レビュー"]}>
          {(role) => (
            <div>
              <Icon name={Bot} size={22} />
              {role}
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

function Tasks(props: { running?: boolean }) {
  return (
    <div class="tour-stack">
      <Show when={!props.running}>
        <strong>「検索結果が0件のときの画面を改善して」</strong>
      </Show>
      <For each={["検索条件を調べる", "画面を作る", "テストを用意する"]}>
        {(task, i) => (
          <div>
            <Icon name={[ScanSearch, GitBranch, ListChecks][i()] ?? ListChecks} size={16} />
            {task}
            <Show when={props.running}>
              <span class="tour-meter">
                <span style={{ width: ["100%", "72%", "45%"][i()] }} />
              </span>
            </Show>
          </div>
        )}
      </For>
    </div>
  );
}

function Compare() {
  return (
    <div class="tour-columns tour-compare">
      <For each={["検索し直す", "条件を解除", "条件を変更"]}>
        {(action, i) => (
          <div>
            <b>{["A", "B", "C"][i()]}</b>
            <Icon name={ScanSearch} size={21} />
            結果なし<span>{action}</span>
          </div>
        )}
      </For>
    </div>
  );
}

function Knowledge() {
  return (
    <div class="tour-stack">
      <div>
        <Icon name={ScanSearch} size={17} />
        発見<span>スマホでは解除ボタンが隠れる</span>
      </div>
      <div>
        <Icon name={Check} size={17} />
        決定<span>検索欄の下に移す</span>
      </div>
      <div>
        <Icon name={Sparkles} size={17} />
        次の依頼<span>商品一覧にも同じ方針を共有</span>
      </div>
    </div>
  );
}

function Automation() {
  return (
    <div class="tour-stack">
      <div>
        <time>09:00</time>GitHub CI<span>テスト失敗</span>
      </div>
      <div>
        <time>09:01</time>Coordinator<span>調査を依頼</span>
      </div>
      <div>
        <time>09:05</time>Worker<span>原因と修正案を報告</span>
      </div>
    </div>
  );
}

function Decision() {
  return (
    <div class="tour-phone">
      <strong>
        <Icon name={Smartphone} size={15} /> Inbox
      </strong>
      <div>検索画面の変更を採用しますか？</div>
      <span>
        <Icon name={CircleCheck} size={15} />
        テスト成功・レビュー済み
      </span>
      <div>
        <span>見送る</span>
        <b>採用する</b>
      </div>
    </div>
  );
}

const scenes = [
  {
    title: "あなた専属のAIチーム",
    view: Team,
    body: "プロジェクトの進行役（Coordinator）に目標を伝えると、作業を分けて担当AI（Worker）に依頼できます。検索画面の改善を例に、仕事の流れを見てみましょう。",
  },
  {
    title: "目標を伝えるだけ",
    view: Tasks,
    body: "まずは「何に困っているか」を会話に書きます。進行役に計画を立ててもらい、Tasks で作業の一覧を確認できます。調査だけ任せたいときは、その範囲も伝えましょう。",
  },
  {
    title: "チームが同時に動き出す",
    view: () => <Tasks running />,
    body: "独立した作業は複数のAIで並行して進められます。Workers から個別の会話を開けます。担当AIが完了を報告すると、進行役は結果を確認して次の指示を出せます。",
  },
  {
    title: "より良い答えを選ぶ",
    view: Compare,
    body: "方針に迷ったら、リポジトリを接続して Compare を開きます。Arena では2〜4種類のAIが同じ出発点から別々に実装します。プレビューや差分、検証結果を見比べて採用する案を選べます。",
  },
  {
    title: "仕事をするたびに賢くなる",
    view: Knowledge,
    body: "担当AIが発見を提案し、進行役やあなたが採用すると、同じプロジェクトの次の依頼に Context の知識が自動で引き継がれます。",
    detail:
      "検証の成否、修正回数、採用実績も集計します。十分な実績と差があれば、作業の種類ごとにAIの設定変更を提案します。反映するかはあなたが選べます。",
  },
  {
    title: "離れていても仕事が進む",
    view: Automation,
    body: "Settings & status の Subscriptions で、CIの失敗や定期スケジュールをきっかけに作業を始められます。ホストを起動しておけば、画面を離れている間も調査を任せられます。",
  },
  {
    title: "最後の判断はあなたに",
    view: Decision,
    body: "権限の確認や判断の依頼は Inbox に届きます。差分や検証結果を確かめて判断しましょう。Remote access でスマホをペアリングすれば、外出先でも権限の承認ができます。",
  },
];

export function TourScene(props: {
  onGuide: () => void;
  onStart: (() => void) | undefined;
  onClose: () => void;
}) {
  const [index, setIndex] = createSignal(0);
  const last = () => index() === scenes.length - 1;
  let title!: HTMLHeadingElement;
  onMount(() => title.focus());
  function move(n: number) {
    setIndex(n);
    title.focus();
  }
  return (
    <div class="tour-story" lang="ja">
      <div class="tour-progress">
        <span>
          {index() + 1} / {scenes.length}
        </span>
        <For each={scenes}>{(_, i) => <span classList={{ filled: i() <= index() }} />}</For>
      </div>
      <h3 ref={title} tabIndex={-1}>
        {scenes[index()]?.title}
      </h3>
      <Show when={scenes[index()]} keyed>
        {(scene) => (
          <div class="tour-stage" aria-hidden="true">
            <small>デモ</small>
            <scene.view />
          </div>
        )}
      </Show>
      <div aria-live="polite" aria-atomic="true">
        <p>{scenes[index()]?.body}</p>
        <Show when={scenes[index()]?.detail}>{(detail) => <p>{detail()}</p>}</Show>
      </div>
      <Show when={last() && props.onStart}>
        {(start) => (
          <button type="button" class="ap-choose w-full" onClick={start()}>
            新しいプロジェクトを作成
          </button>
        )}
      </Show>
      <footer>
        <button type="button" class="ap-link mr-auto" onClick={props.onGuide}>
          目的別ガイド
        </button>
        <button
          type="button"
          class="ap-compare-button"
          disabled={!index()}
          onClick={() => move(index() - 1)}
        >
          戻る
        </button>
        <button
          type="button"
          class={last() && props.onStart ? "ap-compare-button" : "ap-choose"}
          onClick={() => (last() ? props.onClose() : move(index() + 1))}
        >
          {last() ? "完了" : "次へ"}
        </button>
      </footer>
    </div>
  );
}
