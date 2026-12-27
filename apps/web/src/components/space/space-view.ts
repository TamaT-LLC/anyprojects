export function spaceMainProps(open: boolean) {
  return {
    "data-space-view": open ? "true" : undefined,
    style: { isolation: open ? "isolate" : undefined },
  } as const;
}
