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
import { t as tr } from "../i18n/index.js";
import { Button } from "./ui/index.js";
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
        <For each={[tr("Research"), tr("Implementation"), tr("Review")]}>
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
        <strong>{tr("“Improve the empty search screen”")}</strong>
      </Show>
      <For each={[tr("Investigate filters"), tr("Build the screen"), tr("Prepare tests")]}>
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
      <For each={[tr("Search again"), tr("Reset filters"), tr("Change filters")]}>
        {(action, i) => (
          <div>
            <b>{["A", "B", "C"][i()]}</b>
            <Icon name={ScanSearch} size={21} />
            {tr("No results")}
            <span>{action}</span>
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
        {tr("Discovery")}
        <span>{tr("Reset is hidden on mobile")}</span>
      </div>
      <div>
        <Icon name={Check} size={17} />
        {tr("Decision")}
        <span>{tr("Move below search")}</span>
      </div>
      <div>
        <Icon name={Sparkles} size={17} />
        {tr("Next request")}
        <span>{tr("Use the same approach for products")}</span>
      </div>
    </div>
  );
}

function Automation() {
  return (
    <div class="tour-stack">
      <div>
        <time>09:00</time>GitHub CI<span>{tr("Test failed")}</span>
      </div>
      <div>
        <time>09:01</time>Coordinator<span>{tr("Investigate")}</span>
      </div>
      <div>
        <time>09:05</time>Worker<span>{tr("Report cause and fix")}</span>
      </div>
    </div>
  );
}

function Decision() {
  return (
    <div class="tour-phone">
      <strong>
        <Icon name={Smartphone} size={15} /> {tr("Inbox")}
      </strong>
      <div>{tr("Adopt the search changes?")}</div>
      <span>
        <Icon name={CircleCheck} size={15} />
        {tr("Tests passed and reviewed")}
      </span>
      <div>
        <span>{tr("Skip")}</span>
        <b>{tr("Adopt")}</b>
      </div>
    </div>
  );
}

const scenes = [
  {
    get title() {
      return tr("Your own team of agents");
    },
    view: Team,
    get body() {
      return tr(
        "Tell the Coordinator your goal and it can delegate to Workers. Let’s improve a search screen together.",
      );
    },
  },
  {
    get title() {
      return tr("Describe your goal");
    },
    view: Tasks,
    get body() {
      return tr(
        "Explain the problem in chat. Ask the Coordinator to plan and review the list under Tasks. Specify if you only want research.",
      );
    },
  },
  {
    get title() {
      return tr("Work in parallel");
    },
    view: () => <Tasks running />,
    get body() {
      return tr(
        "Agents can work independently. Open their conversations under Workers. The Coordinator can review results and send further instructions.",
      );
    },
  },
  {
    get title() {
      return tr("Choose an approach");
    },
    view: Compare,
    get body() {
      return tr(
        "Connect a repository and open Compare. In Arena, two to four agents implement alternatives from the same starting point. Compare previews, diffs and verification results.",
      );
    },
  },
  {
    get title() {
      return tr("Learn from each task");
    },
    view: Knowledge,
    get body() {
      return tr(
        "When you or the Coordinator accepts a discovery from a Worker, the next request in the project inherits it through Context.",
      );
    },
    get detail() {
      return tr(
        "Verification results, repairs and adoption rates inform suggested agent settings when there is enough evidence. You decide whether to apply them.",
      );
    },
  },
  {
    get title() {
      return tr("Keep working while away");
    },
    view: Automation,
    get body() {
      return tr(
        "Use Settings & status → Subscriptions to start work on CI failures or a schedule. Keep the host running to delegate research while away.",
      );
    },
  },
  {
    get title() {
      return tr("You make the final call");
    },
    view: Decision,
    get body() {
      return tr(
        "Find requests in Inbox and review diffs and checks before deciding. Pair your phone in Remote access to approve on the go.",
      );
    },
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
    <div class="tour-story">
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
            <small>{tr("Demo")}</small>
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
          <Button type="button" variant="primary" class="w-full" onClick={start()}>
            {tr("Create a new project")}
          </Button>
        )}
      </Show>
      <footer>
        <button type="button" class="ap-link mr-auto" onClick={props.onGuide}>
          {tr("Guides")}
        </button>
        <Button
          type="button"
          variant="secondary"
          disabled={!index()}
          onClick={() => move(index() - 1)}
        >
          {tr("Back")}
        </Button>
        <Button
          type="button"
          variant={last() && props.onStart ? "secondary" : "primary"}
          onClick={() => (last() ? props.onClose() : move(index() + 1))}
        >
          {last() ? tr("Done") : tr("Next")}
        </Button>
      </footer>
    </div>
  );
}
