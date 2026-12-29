import {
  batch,
  createEffect,
  createMemo,
  createRenderEffect,
  createSignal,
  on,
  onCleanup,
  untrack,
} from "solid-js";
import { animateNavigation } from "../../motion.js";
import { LOAD_OLDER_TIMELINE_STEP } from "./timeline-helpers.js";
import type { TimelineModel } from "./timeline-model.js";
import type { ChatTimelineProps } from "./timeline-props.js";

export type TimelineScroll = ReturnType<typeof createTimelineScroll>;

export function createTimelineScroll(props: ChatTimelineProps, model: TimelineModel) {
  const {
    timeline,
    visibleIds,
    windowedIds,
    pinnedStartId,
    setPinnedStartId,
    setVisibleLimit,
    resetTimelineWindow,
    hiddenOlderCount,
  } = model;
  const [awayFromBottom, setAwayFromBottom] = createSignal(false);
  let scrollContainer: HTMLDivElement | undefined;
  let historyContent: HTMLDivElement | undefined;
  let stickToBottom = true;
  let expectedAutoScrollTop: number | null = null;
  const snapToBottom = () => {
    if (!scrollContainer) return;
    const maxTop = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
    expectedAutoScrollTop = maxTop;
    scrollContainer.scrollTop = maxTop;
  };

  const bindViewport = (element: HTMLDivElement) => {
    scrollContainer = element;
  };
  const bindContent = (element: HTMLDivElement) => {
    historyContent = element;
  };
  const followLatest = () => {
    resetTimelineWindow();
    stickToBottom = true;
    setAwayFromBottom(false);
  };
  const jumpToLatest = () => {
    followLatest();
    snapToBottom();
  };
  const newBelow = () =>
    props.unread ||
    props.itemIds.some((id) => {
      const m = props.items[id];
      return m?.kind === "message" && m.role === "assistant" && m.status === "streaming";
    });
  const observeThread = (onThreadChange: () => void) => {
    onCleanup(() => props.onLeave?.());
    const activeThreadId = createMemo(() => props.thread?.id);
    createEffect(() => {
      const id = activeThreadId();
      if (id && !props.historyLoading && !props.newChat) props.onView?.(id, awayFromBottom());
      else props.onLeave?.();
    });
    createEffect(
      on(
        activeThreadId,
        () => {
          onThreadChange();
          const cancel = animateNavigation(scrollContainer);
          if (cancel) onCleanup(cancel);
        },
        { defer: true },
      ),
    );

    // Re-anchor to the latest message once on-demand archived thread history finishes loading,
    // unless the user has already scrolled away.
    createEffect(
      on(
        () => [props.thread?.id, Boolean(props.historyLoading)] as const,
        ([threadId, loading], prev) => {
          if (prev && prev[0] === threadId && prev[1] && !loading && stickToBottom) {
            snapToBottom();
          }
        },
        { defer: true },
      ),
    );
  };
  const toggleProgress = (details: HTMLDetailsElement) => {
    const viewport = scrollContainer;
    if (!viewport) return;
    // Pause before the native disclosure resizes the history. Otherwise the bottom
    // observer scrolls the summary off screen on short viewports.
    stickToBottom = false;
    if (pinnedStartId() === null) {
      setPinnedStartId(untrack(windowedIds)[0] ?? null);
    }
    expectedAutoScrollTop = null;
    // Chrome can also anchor the history to the previous bottom on re-open.
    // Limit the opt-out to this layout change so streamed messages stay anchored.
    viewport.style.overflowAnchor = "none";
    details.addEventListener(
      "toggle",
      () => {
        const bounds = viewport.getBoundingClientRect();
        viewport.style.removeProperty("overflow-anchor");
        if (!viewport.contains(details)) return;
        if (!details.open) {
          handleScroll();
          return;
        }
        // Only shift a low summary enough to expose the first row. Inserting the
        // Latest button here would resize the composer under the user's finger.
        const first = details.querySelector(".ap-work-row");
        if (!first) return;
        const room = details.getBoundingClientRect().top - bounds.top;
        const hidden = first.getBoundingClientRect().bottom - bounds.bottom;
        if (room > 0 && hidden > 0) {
          viewport.scrollTop += Math.min(room, hidden);
          expectedAutoScrollTop = viewport.scrollTop;
        }
        stickToBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 1;
        if (stickToBottom && pinnedStartId() !== null) {
          const currentRenderedCount = untrack(windowedIds).length;
          batch(() => {
            setPinnedStartId(null);
            setVisibleLimit((prev) => Math.max(prev, currentRenderedCount));
          });
        }
      },
      { once: true },
    );
  };
  let loadingOlderInProgress = false;
  let autoLoadPageRafId: number | null = null;
  let lastAutoLoadPageAt = 0;
  let prevTrackedThreadId: string | undefined;
  let prevVisibleIds: readonly string[] = [];
  let pendingPrependAnchor: {
    readonly generation: number;
    readonly threadId: string | undefined;
    readonly prevScrollHeight: number;
    readonly prevScrollTop: number;
    readonly leadingItemShifted: boolean;
    readonly primaryAnchor: { readonly id: string; readonly beforeTop: number } | null;
    readonly fallbackAnchor: { readonly id: string; readonly beforeTop: number } | null;
    readonly mergedLeaderId: string | null;
  } | null = null;
  let prependAnchorGeneration = 0;

  const clearPendingPrependAnchor = () => {
    prependAnchorGeneration += 1;
    if (pendingPrependAnchor !== null) {
      pendingPrependAnchor = null;
      scrollContainer?.style.removeProperty("overflow-anchor");
    }
  };

  const cancelScheduledOlderHistoryPage = () => {
    if (autoLoadPageRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(autoLoadPageRafId);
      autoLoadPageRafId = null;
    }
  };
  onCleanup(() => {
    cancelScheduledOlderHistoryPage();
    clearPendingPrependAnchor();
  });

  const requestOlderHistoryPage = () => {
    cancelScheduledOlderHistoryPage();
    if (
      !props.hasMoreHistory ||
      props.loadingOlderHistory ||
      !props.isConnected ||
      !props.onLoadOlderHistory
    ) {
      return;
    }
    stickToBottom = false;
    setAwayFromBottom(true);
    // Anchor the current top rendered item and exact rendered count so when the older page
    // arrives asynchronously, windowedIds holds steady until Phase 1 captures scrollHeight
    // and Phase 2 adjusts scrollTop after <For> commits the newly prepended DOM nodes.
    const rendered = untrack(windowedIds);
    batch(() => {
      setVisibleLimit(rendered.length);
      setPinnedStartId(rendered[0] ?? null);
    });
    props.onLoadOlderHistory();
  };

  const scheduleAutoOlderHistoryPage = () => {
    if (
      autoLoadPageRafId !== null ||
      !props.hasMoreHistory ||
      props.loadingOlderHistory ||
      props.olderHistoryError ||
      !props.isConnected ||
      !props.onLoadOlderHistory
    ) {
      return;
    }
    const nowMs = Date.now();
    if (nowMs - lastAutoLoadPageAt < 250) {
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      lastAutoLoadPageAt = nowMs;
      requestOlderHistoryPage();
      return;
    }
    autoLoadPageRafId = requestAnimationFrame(() => {
      autoLoadPageRafId = null;
      if (
        !scrollContainer ||
        stickToBottom ||
        scrollContainer.scrollTop >= 240 ||
        hiddenOlderCount() > 0 ||
        props.loadingOlderHistory ||
        props.olderHistoryError ||
        !props.hasMoreHistory ||
        !props.isConnected
      ) {
        return;
      }
      lastAutoLoadPageAt = Date.now();
      requestOlderHistoryPage();
    });
  };

  const loadOlderMessages = () => {
    if (loadingOlderInProgress || hiddenOlderCount() <= 0) {
      return;
    }
    const viewport = scrollContainer;
    const prevScrollHeight = viewport ? viewport.scrollHeight : 0;
    const prevScrollTop = viewport ? viewport.scrollTop : 0;
    loadingOlderInProgress = true;
    stickToBottom = false;
    if (viewport) {
      viewport.style.overflowAnchor = "none";
    }
    try {
      const currentRenderedCount = untrack(windowedIds).length;
      batch(() => {
        setPinnedStartId(null);
        setVisibleLimit(currentRenderedCount + LOAD_OLDER_TIMELINE_STEP);
      });
      setPinnedStartId(untrack(windowedIds)[0] ?? null);
      if (viewport) {
        const delta = viewport.scrollHeight - prevScrollHeight;
        if (delta > 0) {
          const nextTop = prevScrollTop + delta;
          expectedAutoScrollTop = nextTop;
          viewport.scrollTop = nextTop;
        }
        viewport.style.removeProperty("overflow-anchor");
      }
    } finally {
      loadingOlderInProgress = false;
    }
  };
  const handleScroll = () => {
    if (!scrollContainer || props.historyLoading) {
      return;
    }
    if (
      expectedAutoScrollTop !== null &&
      Math.abs(scrollContainer.scrollTop - expectedAutoScrollTop) <= 2
    ) {
      expectedAutoScrollTop = null;
      return;
    }
    expectedAutoScrollTop = null;
    const distanceFromBottom =
      scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight;
    stickToBottom = distanceFromBottom < 80;
    if (!stickToBottom) {
      if (pinnedStartId() === null) {
        setPinnedStartId(untrack(windowedIds)[0] ?? null);
      }
    } else if (pinnedStartId() !== null) {
      cancelScheduledOlderHistoryPage();
      const currentRenderedCount = untrack(windowedIds).length;
      batch(() => {
        setPinnedStartId(null);
        setVisibleLimit((prev) => Math.max(prev, currentRenderedCount));
      });
    }
    setAwayFromBottom(!stickToBottom);
    if (!stickToBottom && scrollContainer.scrollTop < 240) {
      if (hiddenOlderCount() > 0) {
        loadOlderMessages();
      } else if (
        props.hasMoreHistory &&
        !props.loadingOlderHistory &&
        !props.olderHistoryError &&
        props.isConnected &&
        props.onLoadOlderHistory
      ) {
        scheduleAutoOlderHistoryPage();
      }
    }
  };

  const observeHistory = () => {
    createEffect(() => {
      const target = props.surfaceTarget;
      if (!target || target.threadId !== props.thread?.id || props.historyLoading) return;
      if (!visibleIds().includes(target.id)) {
        if (props.loadingOlderHistory) return;
        if (!props.hasMoreHistory || props.olderHistoryError || !props.onLoadOlderHistory?.())
          props.onSurfaceLocationEnd?.();
        return;
      }
      stickToBottom = false;
      setPinnedStartId(target.id);
      queueMicrotask(() => {
        if (props.surfaceTarget !== target) return;
        const card = Array.from(
          scrollContainer?.querySelectorAll<HTMLElement>(
            "[data-html-artifact-id], [data-message-id]",
          ) ?? [],
        ).find(
          (el) => el.dataset.htmlArtifactId === target.id || el.dataset.messageId === target.id,
        );
        if (card) {
          card.focus({ preventScroll: true });
          card.scrollIntoView({ block: "center" });
        }
        props.onSurfaceLocationEnd?.();
      });
    });
    // Phase 1 (createRenderEffect declared BEFORE <For> in JSX): runs strictly BEFORE <For>
    // mutates any DOM nodes, detecting prepends even when groupCompletedSteps absorbs the prior
    // leading tool call or when a pinned inflight item remains at index 0.
    createRenderEffect(() => {
      const tid = props.thread?.id;
      const ids = visibleIds();
      if (tid !== prevTrackedThreadId) {
        cancelScheduledOlderHistoryPage();
        clearPendingPrependAnchor();
        prevTrackedThreadId = tid;
        prevVisibleIds = ids;
        return;
      }
      const prevIds = prevVisibleIds;
      prevVisibleIds = ids;
      if (prevIds.length === 0 || ids.length === 0) {
        return;
      }

      // Find the earliest surviving item from prevIds that shifted forward in ids
      // (handles normal prepends, tool-group boundary merges where prevIds[0] is absorbed,
      // and pinned inflight items remaining at index 0 while older items insert after them).
      const nextIndexById = new Map<string, number>();
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        if (id !== undefined) {
          nextIndexById.set(id, i);
        }
      }
      let addedCount = 0;
      let shiftedBackward = false;
      for (let i = 0; i < prevIds.length; i += 1) {
        const prevId = prevIds[i];
        if (prevId === undefined) continue;
        const nextIdx = nextIndexById.get(prevId);
        if (nextIdx !== undefined) {
          if (nextIdx > i) {
            addedCount = nextIdx - i;
            break;
          }
          if (nextIdx < i) {
            shiftedBackward = true;
          }
        }
      }
      const prevFirst = prevIds[0];
      const nextFirst = ids[0];
      const topLeaderMerged =
        addedCount === 0 &&
        !shiftedBackward &&
        ids.length >= prevIds.length &&
        prevFirst !== undefined &&
        nextFirst !== undefined &&
        prevFirst !== nextFirst &&
        !nextIndexById.has(prevFirst);
      if (addedCount <= 0 && !topLeaderMerged) {
        return;
      }

      const viewport = scrollContainer;
      if (viewport && !stickToBottom) {
        prependAnchorGeneration += 1;
        viewport.style.overflowAnchor = "none";

        // Capture the first visible timeline item's viewport-relative position BEFORE <For>
        // mutates DOM so insertions below the currently read item (e.g. a pinned streaming
        // item at index 0) produce delta === 0 and never jump the reader out of view.
        let primaryAnchor: { readonly id: string; readonly beforeTop: number } | null = null;
        let fallbackAnchor: { readonly id: string; readonly beforeTop: number } | null = null;
        let mergedLeaderId: string | null = null;
        if (
          typeof viewport.querySelectorAll === "function" &&
          typeof viewport.getBoundingClientRect === "function"
        ) {
          const viewportTop = viewport.getBoundingClientRect().top;
          const itemEls = viewport.querySelectorAll<HTMLElement>("[data-timeline-item-id]");
          let lastMeasured: { readonly id: string; readonly beforeTop: number } | null = null;
          for (const el of itemEls) {
            if (typeof el.getBoundingClientRect !== "function") continue;
            const itemId = el.getAttribute("data-timeline-item-id");
            if (!itemId) continue;
            const rect = el.getBoundingClientRect();
            const relTop = rect.top - viewportTop;
            const relBottom = rect.bottom - viewportTop;
            lastMeasured = { id: itemId, beforeTop: relTop };
            if (!primaryAnchor) {
              if (relBottom > 0) {
                primaryAnchor = lastMeasured;
              }
            } else if (!fallbackAnchor && nextIndexById.has(itemId)) {
              fallbackAnchor = lastMeasured;
              break;
            }
          }
          if (!primaryAnchor && lastMeasured) {
            primaryAnchor = lastMeasured;
          }
          if (primaryAnchor && !nextIndexById.has(primaryAnchor.id)) {
            const groups = untrack(() => timeline().groups);
            for (const [leaderId, group] of groups.entries()) {
              if (group.some((entry) => entry.id === primaryAnchor?.id)) {
                mergedLeaderId = leaderId;
                break;
              }
            }
          }
        }
        const prevFirstNextIdx = prevFirst !== undefined ? nextIndexById.get(prevFirst) : undefined;
        const leadingItemShifted =
          topLeaderMerged || (prevFirstNextIdx !== undefined && prevFirstNextIdx > 0);

        const anchor = {
          generation: prependAnchorGeneration,
          threadId: tid,
          prevScrollHeight: viewport.scrollHeight,
          prevScrollTop: viewport.scrollTop,
          leadingItemShifted,
          primaryAnchor,
          fallbackAnchor,
          mergedLeaderId,
        };
        pendingPrependAnchor = anchor;
        // Phase 2: microtask runs strictly AFTER Solid finishes all nested <For>/<Show>
        // createRenderEffect DOM updates and BEFORE browser paint (works at scrollTop === 0 & > 0).
        queueMicrotask(() => {
          if (pendingPrependAnchor !== anchor || anchor.generation !== prependAnchorGeneration) {
            return;
          }
          pendingPrependAnchor = null;
          const el = scrollContainer;
          if (!el) {
            return;
          }
          try {
            if (anchor.threadId === untrack(() => props.thread?.id) && !stickToBottom) {
              let appliedDomAnchor = false;
              if (
                anchor.primaryAnchor &&
                typeof el.querySelectorAll === "function" &&
                typeof el.getBoundingClientRect === "function"
              ) {
                const targetPrimaryId = anchor.primaryAnchor.id;
                const targetFallbackId = anchor.fallbackAnchor?.id ?? null;
                const targetMergedId = anchor.mergedLeaderId;
                let primaryEl: HTMLElement | null = null;
                let fallbackEl: HTMLElement | null = null;
                let mergedEl: HTMLElement | null = null;
                for (const node of el.querySelectorAll<HTMLElement>("[data-timeline-item-id]")) {
                  const nodeId = node.getAttribute("data-timeline-item-id");
                  if (nodeId === targetPrimaryId) {
                    primaryEl = node;
                    break;
                  }
                  if (targetFallbackId && nodeId === targetFallbackId) {
                    fallbackEl = node;
                  }
                  if (targetMergedId && nodeId === targetMergedId) {
                    mergedEl = node;
                  }
                }
                const viewportTop = el.getBoundingClientRect().top;
                let delta: number | null = null;
                if (primaryEl && typeof primaryEl.getBoundingClientRect === "function") {
                  delta =
                    primaryEl.getBoundingClientRect().top -
                    viewportTop -
                    anchor.primaryAnchor.beforeTop;
                } else if (
                  fallbackEl &&
                  anchor.fallbackAnchor &&
                  typeof fallbackEl.getBoundingClientRect === "function"
                ) {
                  delta =
                    fallbackEl.getBoundingClientRect().top -
                    viewportTop -
                    anchor.fallbackAnchor.beforeTop;
                } else if (mergedEl && typeof mergedEl.getBoundingClientRect === "function") {
                  delta =
                    mergedEl.getBoundingClientRect().top -
                    viewportTop -
                    anchor.primaryAnchor.beforeTop;
                }
                if (delta !== null) {
                  appliedDomAnchor = true;
                  if (Math.abs(delta) >= 0.5) {
                    const nextTop = Math.max(0, el.scrollTop + delta);
                    expectedAutoScrollTop = nextTop;
                    el.scrollTop = nextTop;
                  }
                }
              }
              if (!appliedDomAnchor && anchor.leadingItemShifted) {
                const delta = el.scrollHeight - anchor.prevScrollHeight;
                if (delta > 0) {
                  const nextTop = anchor.prevScrollTop + delta;
                  expectedAutoScrollTop = nextTop;
                  el.scrollTop = nextTop;
                }
              }
            }
          } finally {
            el.style.removeProperty("overflow-anchor");
          }
        });
      }

      const currentRenderedCount = untrack(windowedIds).length;
      batch(() => {
        setPinnedStartId(null);
        if (addedCount > 0) {
          setVisibleLimit((prev) => Math.max(prev, currentRenderedCount) + addedCount);
        }
      });
      if (!stickToBottom) {
        setPinnedStartId(untrack(windowedIds)[0] ?? null);
      }
    });

    // Observe both content and viewport. Deltas, progress updates, a growing draft
    // and opening a panel all change the bottom without necessarily adding a message.
    createEffect(() => {
      if (!scrollContainer || !historyContent) return;
      const viewport = scrollContainer;
      const observer = new ResizeObserver(() => {
        if (!stickToBottom) {
          return;
        }
        const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
        if (Math.abs(viewport.scrollTop - maxTop) > 1) {
          expectedAutoScrollTop = maxTop;
          viewport.scrollTop = maxTop;
        }
      });
      observer.observe(viewport);
      observer.observe(historyContent);
      onCleanup(() => observer.disconnect());
    });
  };
  return {
    awayFromBottom,
    newBelow,
    followLatest,
    jumpToLatest,
    handleScroll,
    loadOlderMessages,
    requestOlderHistoryPage,
    toggleProgress,
    bindViewport,
    bindContent,
    observeThread,
    observeHistory,
  };
}
