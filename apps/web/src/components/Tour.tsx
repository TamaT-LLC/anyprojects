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
import { t as tr } from "../i18n/index.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { Icon } from "./Icon.js";
import { TourScene } from "./TourScene.js";
import { Button } from "./ui/index.js";

const project = {
  icon: FolderGit2,
  get title() {
    return tr("Name your project");
  },
  get body() {
    return tr(
      "Choose + New beside Projects and enter the project name. On mobile, open Projects at the bottom. If you already have a project, open it and continue.",
    );
  },
  get label() {
    return tr("Projects  /  + New");
  },
  get example() {
    return tr("Improve online store search");
  },
};

const chat = [
  {
    icon: SquarePen,
    get title() {
      return tr("Start with a chat");
    },
    get body() {
      return tr(
        "Type your question under “What’s on your mind?” and send it. In another conversation, choose New chat in the sidebar.",
      );
    },
    get label() {
      return tr("New chat");
    },
    get example() {
      return tr("How can we help people when search returns no results?");
    },
  },
  {
    icon: Send,
    get title() {
      return tr("Refine an idea");
    },
    get body() {
      return tr(
        "Add a constraint in the same chat. To save the discussion in a project, choose Add to project at the top.",
      );
    },
    get label() {
      return tr("Follow-up");
    },
    get example() {
      return tr("Shorten the second idea to fit on one line on mobile.");
    },
  },
];

const plan = [
  project,
  {
    icon: FolderGit2,
    get title() {
      return tr("Start with just a name");
    },
    get body() {
      return tr(
        "Choose Create Project without adding a folder. Skip this step for existing projects. A private workspace keeps each project’s discussions and tasks together.",
      );
    },
    get label() {
      return tr("Create Project");
    },
    get example() {
      return tr("Keep search research separate from other work");
    },
  },
  {
    icon: MessageSquare,
    get title() {
      return tr("Describe your goal");
    },
    get body() {
      return tr(
        "Expand the project and open Coordinator. Describe your goal and what to delegate. The Coordinator can split up the work and summarize results.",
      );
    },
    label: "Coordinator",
    get example() {
      return tr(
        "Improve the empty search screen. Explore wording and layout separately, then summarize the options.",
      );
    },
  },
  {
    icon: GitCompare,
    get title() {
      return tr("Check progress");
    },
    get body() {
      return tr(
        "Open Tasks on the right for task status. Open individual conversations under Workers in the sidebar.",
      );
    },
    get label() {
      return tr("Tasks");
    },
    get example() {
      return tr("Review the copy and layout together");
    },
  },
];

const code = [
  project,
  {
    icon: FolderGit2,
    get title() {
      return tr("Open your repository");
    },
    get body() {
      return tr(
        "For a new project, choose + Add repository, select a Git folder, then Add this folder → Create Project. For an existing project, open Settings & status → General → Repositories, choose Connect repository, enter the path and connect. Skip this if connected.",
      );
    },
    get label() {
      return tr("Local repository path");
    },
    example: "/Users/me/projects/shop",
  },
  {
    icon: MessageSquare,
    get title() {
      return tr("Separate conversations by task");
    },
    get body() {
      return tr(
        "Expand the project and choose + beside Workers. Enter a title, pick a model and choose Add.",
      );
    },
    get label() {
      return tr("Workers  /  +");
    },
    get example() {
      return tr("Improve the empty search screen");
    },
  },
  {
    icon: Send,
    get title() {
      return tr("Specify the goal and how to check it");
    },
    get body() {
      return tr(
        "Open the conversation and send your instructions. Review any permission requests before approving.",
      );
    },
    get label() {
      return tr("Send");
    },
    get example() {
      return tr("Show “Try changing your filters” for empty results and add a test.");
    },
  },
  {
    icon: GitCompare,
    get title() {
      return tr("Review changes");
    },
    get body() {
      return tr(
        "Choose View changes above the Worker conversation to inspect files and diffs. Request adjustments in the same conversation.",
      );
    },
    get label() {
      return tr("View changes");
    },
    get example() {
      return tr("− No results\n+ Try changing your filters");
    },
  },
];

const features = [
  {
    icon: MessageSquare,
    get title() {
      return tr("Split a request across agents");
    },
    get body() {
      return tr(
        "Tell the Coordinator your goal. It can assign tasks to Workers, review their results and send follow-up instructions.",
      );
    },
    label: "Coordinator",
    get example() {
      return tr("Investigate search, then propose changes and tests.");
    },
  },
  {
    icon: BookOpen,
    get title() {
      return tr("Keep knowledge in the project");
    },
    get body() {
      return tr(
        "Workers can suggest discoveries for the shared Context. Learning here means recording decisions and findings for future tasks. It does not retrain the models.",
      );
    },
    get label() {
      return tr("Discoveries");
    },
    get example() {
      return tr("The reset button is offscreen on mobile when there are no results.");
    },
  },
  {
    icon: BookOpen,
    get title() {
      return tr("Review what carries forward");
    },
    get body() {
      return tr(
        "The Coordinator can review proposals. In Context → Suggested updates, choose Accept or Reject for pending proposals.",
      );
    },
    get label() {
      return tr("Context");
    },
    get example() {
      return tr(
        "Use Goal for objectives, Architecture for design, Decisions for choices and Discoveries for findings.",
      );
    },
  },
  {
    icon: Send,
    get title() {
      return tr("Pass decisions on to the next agent");
    },
    get body() {
      return tr(
        "Agents receive shared notes with the first request and any changes with subsequent requests. This saves repeating decisions when switching agents.",
      );
    },
    get label() {
      return tr("Decisions");
    },
    get example() {
      return tr(
        "Decision — Put reset below the results.\nNext — Apply this to the product list too.",
      );
    },
  },
  {
    icon: GitCompare,
    get title() {
      return tr("Compare implementations");
    },
    get body() {
      return tr(
        "Connect a repository and open Compare in the Coordinator composer. Select agents and choose Start comparison. Each uses a separate workspace so you can compare results and choose one.",
      );
    },
    get label() {
      return tr("Compare approaches");
    },
    get example() {
      return tr("Ask each agent to make reset easy to reach with one hand and compare layouts.");
    },
  },
  {
    icon: Clock3,
    get title() {
      return tr("Schedule recurring checks");
    },
    get body() {
      return tr(
        "Open Settings & status → Subscriptions and choose Cron. Set a time and prompt. Keep the host running for scheduled checks.",
      );
    },
    get label() {
      return tr("Subscriptions");
    },
    get example() {
      return tr("Every Monday morning, review last week’s changes and list search checks.");
    },
  },
];

const guides = [
  {
    get title() {
      return tr("Learn how agents work and learn");
    },
    get hint() {
      return tr("Delegation, shared knowledge, comparisons and schedules");
    },
    icon: BookOpen,
    steps: features,
  },
  {
    get title() {
      return tr("Ask an agent");
    },
    get hint() {
      return tr("Ask questions, write or brainstorm without a project");
    },
    icon: SquarePen,
    steps: chat,
  },
  {
    get title() {
      return tr("Split work across agents");
    },
    get hint() {
      return tr("Set a goal and check each agent’s progress and results");
    },
    icon: MessageSquare,
    steps: plan,
  },
  {
    get title() {
      return tr("Change local code");
    },
    get hint() {
      return tr("Open a Git folder, request changes and review the diff");
    },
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
      <Icon name={Compass} size={16} /> {tr("Product tour")}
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
    <ConfirmationDialog title={tr("Product tour")} onClose={props.onClose}>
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
        <div class="text-left">
          <h3 ref={heading} tabIndex={-1} class="text-base font-semibold outline-none">
            {guide() ? step().title : tr("What would you like to do?")}
          </h3>
          <Show
            when={guide()}
            fallback={
              <>
                <p>
                  {tr(
                    "Delegate work to multiple agents and reuse what they learn in future requests.",
                  )}
                </p>
                <div class="grid gap-2">
                  <For each={guides}>
                    {(item) => (
                      <button
                        type="button"
                        class="flex items-center gap-3 rounded-xl border ap-line-subtle ap-fill-well-soft p-3 text-left ap-hover-line-accent"
                        onClick={() => navigate(item)}
                      >
                        <Icon name={item.icon} class="shrink-0 ap-ink-accent" size={19} />
                        <span>
                          <strong class="block font-medium">{item.title}</strong>
                          <span class="mt-1 block text-xs leading-relaxed ap-ink-muted">
                            {item.hint}
                          </span>
                        </span>
                      </button>
                    )}
                  </For>
                </div>
                <button type="button" class="ap-link mt-4" onClick={() => setStory(true)}>
                  {tr("Replay the tour")}
                </button>
              </>
            }
          >
            <div aria-live="polite" aria-atomic="true">
              <div class="mt-3 flex items-center gap-3 text-xs ap-ink-accent">
                {index() + 1} / {steps().length}
                <div class="h-1 flex-1 overflow-hidden rounded-full ap-fill-raised">
                  <div
                    class="h-full ap-fill-accent"
                    style={{ width: `${(100 * (index() + 1)) / steps().length}%` }}
                  />
                </div>
              </div>

              <p>{step().body}</p>
              <div class="rounded-xl border ap-line-subtle ap-fill-well-soft p-4">
                <div class="mb-3 flex items-center gap-2 text-xs ap-ink-accent">
                  <Show when={step()} keyed>
                    {(current) => <Icon name={current.icon} size={16} />}
                  </Show>
                  {step().label}
                  <span class="ml-auto ap-ink-muted">{tr("Example")}</span>
                </div>
                <div class="whitespace-pre-line rounded-lg ap-fill-raised p-3 text-sm">
                  {step().example}
                </div>
              </div>
            </div>
          </Show>
        </div>
        <Show when={guide()}>
          <footer>
            <button type="button" class="ap-link mr-auto" onClick={() => navigate(undefined)}>
              {tr("Choose a goal")}
            </button>
            <Button
              type="button"
              variant="secondary"
              disabled={index() === 0}
              onClick={() => navigate(guide(), index() - 1)}
            >
              {tr("Back")}
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => (last() ? props.onClose() : navigate(guide(), index() + 1))}
            >
              {last() ? tr("Done") : tr("Next")}
            </Button>
          </footer>
        </Show>
      </Show>
    </ConfirmationDialog>
  );
}
