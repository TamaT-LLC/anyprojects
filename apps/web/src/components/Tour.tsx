import {
  BookOpen,
  Clock3,
  Compass,
  FolderGit2,
  GitCompare,
  MessageSquare,
  Send,
  SquarePen,
} from "lucide";
import { createSignal, For, Show } from "solid-js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { Icon } from "./Icon.js";
import { TourScene } from "./TourScene.js";

const project = {
  icon: FolderGit2,
  title: "プロジェクトに名前を付ける",
  body: "サイドバーの Projects の横で「+ New」を押し、Project name に名前を入力します。スマホでは画面下の Projects から開けます。すでにプロジェクトがあれば、それを開いて次へ進みます。",
  label: "Projects  /  + New",
  example: "オンラインストアの検索改善",
};

const chat = [
  {
    icon: SquarePen,
    title: "まずはチャットで相談する",
    body: "「What’s on your mind?」が見えていれば、そのまま入力欄に質問を書いて送信します。別の会話を開いているときは、サイドバーの New chat で新しく始めます。",
    label: "New chat",
    example: "検索結果が空のとき、どんな案内を出すと親切？",
  },
  {
    icon: Send,
    title: "返ってきた案を絞り込む",
    body: "回答を読んで、同じ入力欄から条件を追加します。相談をプロジェクトに残したくなったら、会話上部の Add to project から移動先を選べます。",
    label: "追加の質問",
    example: "2番目の案を、スマホで1行に収まるように短くして。",
  },
];

const plan = [
  project,
  {
    icon: FolderGit2,
    title: "名前だけで始める",
    body: "まだコードがなくても、フォルダを追加せずに Create Project を押せます。作成済みならこの手順は不要です。専用の作業場所では、相談や作業をプロジェクトごとにまとめられます。",
    label: "Create Project",
    example: "検索改善についての相談と調査を、ほかの仕事と分けて管理",
  },
  {
    icon: MessageSquare,
    title: "全体の目標を伝える",
    body: "Projects でプロジェクトを展開し、進行役の Coordinator を開きます。入力欄に目標と任せたい範囲を書いて送信します。作業を分けて担当のAIに依頼し、結果をまとめてもらえます。",
    label: "Coordinator",
    example:
      "検索結果が0件のときの案内を改善したい。文言の提案と画面構成の検討に分けて、結果をまとめて。",
  },
  {
    icon: GitCompare,
    title: "作業の進み具合を確認する",
    body: "右側のパネルで Tasks を開くと、登録されたタスクの状態を確認できます。各担当の詳しいやりとりは、サイドバーの Workers から開きます。",
    label: "Tasks",
    example: "文言の提案が終わったら、画面構成と合わせて確認",
  },
];

const code = [
  project,
  {
    icon: FolderGit2,
    title: "作業するリポジトリを開く",
    body: "新規なら「+ Add repository」で Git フォルダを選び、Add this folder → Create Project と進みます。既存なら Settings & status → General → Repositories で Connect repository を押し、パスを入力して Connect を押します。接続済みなら次へ進みます。",
    label: "Local repository path",
    example: "/Users/me/projects/shop",
  },
  {
    icon: MessageSquare,
    title: "作業ごとに会話を分ける",
    body: "プロジェクトを展開し、Workers の + Thread を選びます。作業名を入力し、モデルを選んで Add を押すと、専用の会話ができます。",
    label: "Workers  /  + Thread",
    example: "検索結果が空のときの案内を改善",
  },
  {
    icon: Send,
    title: "ゴールと確認方法を伝える",
    body: "作成した会話を開き、入力欄に依頼を書いて送信します。権限の確認が表示されたら、実行内容を読んで許可するか決めます。",
    label: "Send",
    example: "検索結果が0件なら「条件を変えて検索してください」と表示して、テストも追加して。",
  },
  {
    icon: GitCompare,
    title: "変更内容を確認する",
    body: "ワーカーの会話上部にある View changes で、変更したファイルと差分を確認します。修正が必要なら、同じ会話で続けて依頼できます。",
    label: "View changes",
    example: "−  結果なし\n+  条件を変えて検索してください",
  },
];

const features = [
  {
    icon: MessageSquare,
    title: "ひとつの依頼を、複数のAIで進める",
    body: "進行役のAI（Coordinator）に目標を伝えると、作業を分けて担当AI（Worker）に任せられます。進行役は担当から完了報告を受け取ると、結果の確認や次の指示に進めます。",
    label: "Coordinator",
    example: "検索画面を改善したい。まず現状を調べて、調査結果をもとに修正案とテスト案を作って。",
  },
  {
    icon: BookOpen,
    title: "仕事で得た知識をプロジェクトに残す",
    body: "担当AIは作業中に気づいたことを、プロジェクトの共有メモ（Context）に追加するよう提案できます。ここでいう学習は、発見や判断を記録して次の作業に活かす仕組みです。AIモデル自体の再訓練は行いません。",
    label: "Discoveries · 発見",
    example: "検索結果が0件のとき、スマホでは条件を解除するボタンが画面外に隠れる。",
  },
  {
    icon: BookOpen,
    title: "何を引き継ぐか確認する",
    body: "進行役は提案を確認し、採用するか判断できます。あなたもプロジェクトの Context で Suggested updates を開き、保留中の提案を Accept で採用、Reject で却下できます。",
    label: "Context",
    example:
      "Goal に目標、Architecture に設計、Decisions に決定事項、Discoveries に発見を記録します。",
  },
  {
    icon: Send,
    title: "次の担当にも決定事項が伝わる",
    body: "同じプロジェクトのAIには、初回の依頼時に共有メモが自動で渡ります。会話の途中で更新されると、次の依頼時に変更が伝わります。担当が替わっても、合意した方針を毎回説明する手間が減ります。",
    label: "Decisions · 決定事項",
    example:
      "決めたこと：条件解除ボタンは結果のすぐ下に置く。\n次の依頼：「同じ方針で商品一覧も直して」",
  },
  {
    icon: GitCompare,
    title: "同じ課題で複数の実装を比べる",
    body: "リポジトリを接続したら、進行役の入力欄にある Compare を開きます。使うAIを選んで Start comparison を押すと、それぞれ別の作業場所で実装が進みます。結果を見比べて採用する案を選べます。",
    label: "Compare approaches",
    example: "「条件解除ボタンを片手で押しやすくして」と同じ依頼を出し、配置や操作感を比べる。",
  },
  {
    icon: Clock3,
    title: "定期的な確認を自動で始める",
    body: "プロジェクトを開き、Settings & status の Subscriptions で Cron を選ぶと、時刻と依頼内容を設定できます。定期的な点検を進行役に任せるには、実行時にホストを起動しておきます。",
    label: "Subscriptions",
    example: "毎週月曜の朝に「先週の変更を調べて、検索画面で再確認したい点をまとめて」と依頼する。",
  },
];

const guides = [
  {
    title: "AIが仕事を進め、学ぶ仕組みを知りたい",
    hint: "作業の分担、知識の引き継ぎ、実装の比較、定期実行",
    icon: BookOpen,
    steps: features,
  },
  {
    title: "まずはAIに相談したい",
    hint: "プロジェクトを作らずに質問、文章作成、アイデア出し",
    icon: SquarePen,
    steps: chat,
  },
  {
    title: "複数のAIに仕事を分けたい",
    hint: "目標を伝えて、担当ごとの進捗と結果を確認",
    icon: MessageSquare,
    steps: plan,
  },
  {
    title: "手元のコードを変更したい",
    hint: "Git フォルダを開き、修正を依頼して差分を確認",
    icon: FolderGit2,
    steps: code,
  },
];

export function TourButton(props: { sidebar?: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      class={props.sidebar ? "ap-nav-row" : "ap-small"}
      aria-haspopup="dialog"
      onClick={props.onOpen}
    >
      <Icon name={Compass} size={16} /> Product tour
    </button>
  );
}

export function Tour(props: { onClose: () => void; onCreate: (() => void) | undefined }) {
  const [story, setStory] = createSignal(true);
  const openProject = () => {
    props.onClose();
    props.onCreate?.();
  };
  const [index, setIndex] = createSignal(0);
  const [guide, setGuide] = createSignal<(typeof guides)[number]>();
  const steps = () => guide()?.steps ?? [];
  const step = () => steps()[index()] ?? project;
  let heading!: HTMLHeadingElement;
  function navigate(target: (typeof guides)[number] | undefined, n = 0) {
    setIndex(n);
    setGuide(target);
    heading.focus();
  }
  const last = () => index() === steps().length - 1;
  return (
    <ConfirmationDialog title="Product tour" onClose={props.onClose}>
      <Show
        when={!story()}
        fallback={
          <TourScene
            onGuide={() => {
              setStory(false);
              heading.focus();
            }}
            onStart={props.onCreate ? openProject : undefined}
            onClose={props.onClose}
          />
        }
      >
        <div lang="ja" class="text-left">
          <h3 ref={heading} tabIndex={-1} class="text-base font-semibold outline-none">
            {guide() ? step().title : "何から始めますか？"}
          </h3>
          <Show
            when={guide()}
            fallback={
              <>
                <p>
                  AnyProjects では、複数のAIに作業を任せ、そこで得た知識を次の依頼に活かせます。
                </p>
                <div class="grid gap-2">
                  <For each={guides}>
                    {(item) => (
                      <button
                        type="button"
                        class="flex items-center gap-3 rounded-xl border border-white/10 bg-black/20 p-3 text-left hover:border-sky-300/50"
                        onClick={() => navigate(item)}
                      >
                        <Icon name={item.icon} class="shrink-0 text-sky-300" size={19} />
                        <span>
                          <strong class="block font-medium">{item.title}</strong>
                          <span class="mt-1 block text-xs leading-relaxed text-zinc-400">
                            {item.hint}
                          </span>
                        </span>
                      </button>
                    )}
                  </For>
                </div>
                <button type="button" class="ap-link mt-4" onClick={() => setStory(true)}>
                  ツアーを最初から見る
                </button>
              </>
            }
          >
            <div aria-live="polite" aria-atomic="true">
              <div class="mt-3 flex items-center gap-3 text-xs text-sky-300">
                {index() + 1} / {steps().length}
                <div class="h-1 flex-1 overflow-hidden rounded-full bg-white/10">
                  <div
                    class="h-full bg-sky-300"
                    style={{ width: `${(100 * (index() + 1)) / steps().length}%` }}
                  />
                </div>
              </div>

              <p>{step().body}</p>
              <div class="rounded-xl border border-white/10 bg-black/20 p-4">
                <div class="mb-3 flex items-center gap-2 text-xs text-sky-300">
                  <Show when={step()} keyed>
                    {(current) => <Icon name={current.icon} size={16} />}
                  </Show>
                  {step().label}
                  <span class="ml-auto text-zinc-400">例</span>
                </div>
                <div class="whitespace-pre-line rounded-lg bg-white/5 p-3 text-sm">
                  {step().example}
                </div>
              </div>
            </div>
          </Show>
        </div>
        <Show when={guide()}>
          <footer>
            <button type="button" class="ap-link mr-auto" onClick={() => navigate(undefined)}>
              目的を選ぶ
            </button>
            <button
              type="button"
              class="ap-compare-button"
              disabled={index() === 0}
              onClick={() => navigate(guide(), index() - 1)}
            >
              戻る
            </button>
            <button
              type="button"
              class="ap-choose"
              onClick={() => (last() ? props.onClose() : navigate(guide(), index() + 1))}
            >
              {last() ? "完了" : "次へ"}
            </button>
          </footer>
        </Show>
      </Show>
    </ConfirmationDialog>
  );
}
