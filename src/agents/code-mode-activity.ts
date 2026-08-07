export type CodeModeRunFinalQuiescence = "quiescent" | "non_quiescent" | "unavailable";

declare const codeModeActivityOwnerBrand: unique symbol;

export type CodeModeActivityOwner = Readonly<{
  [codeModeActivityOwnerBrand]: true;
}>;

export type CodeModeActivityContext = {
  readonly codeModeActivityOwner?: CodeModeActivityOwner;
};

export type CodeModeOwnedActivityContext = {
  readonly codeModeActivityOwner: CodeModeActivityOwner;
};

type CodeModeRunActivity = {
  engaged: boolean;
  activeControls: number;
  unsettledBridgeEntries: number;
  parkedSnapshots: number;
};

const activityByOwner = new WeakMap<CodeModeActivityOwner, CodeModeRunActivity>();

export function createCodeModeActivityOwner(): CodeModeActivityOwner {
  return Object.freeze({}) as CodeModeActivityOwner;
}

export function ensureCodeModeActivityOwner<T extends CodeModeActivityContext>(
  ctx: T,
): T & CodeModeOwnedActivityContext {
  return ctx.codeModeActivityOwner
    ? (ctx as T & CodeModeOwnedActivityContext)
    : { ...ctx, codeModeActivityOwner: createCodeModeActivityOwner() };
}

function beginActivity(
  owner: CodeModeActivityOwner | undefined,
  field: keyof CodeModeRunActivity,
): () => void {
  if (!owner) {
    return () => {};
  }
  const activity = activityByOwner.get(owner);
  if (!activity) {
    return () => {};
  }
  activity.engaged = true;
  activity[field] += 1;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const current = activityByOwner.get(owner);
    if (current === activity) {
      current[field] = Math.max(0, current[field] - 1);
    }
  };
}

export function registerCodeModeRunActivity(owner: CodeModeActivityOwner | undefined): void {
  if (!owner || activityByOwner.has(owner)) {
    return;
  }
  activityByOwner.set(owner, {
    engaged: false,
    activeControls: 0,
    unsettledBridgeEntries: 0,
    parkedSnapshots: 0,
  });
}

export function beginCodeModeControlActivity(owner: CodeModeActivityOwner | undefined): () => void {
  return beginActivity(owner, "activeControls");
}

export function beginCodeModeBridgeActivity(owner: CodeModeActivityOwner | undefined): () => void {
  return beginActivity(owner, "unsettledBridgeEntries");
}

export function beginCodeModeSnapshotActivity(
  owner: CodeModeActivityOwner | undefined,
): () => void {
  return beginActivity(owner, "parkedSnapshots");
}

export function sampleCodeModeRunFinalQuiescence(
  owner: CodeModeActivityOwner | undefined,
): CodeModeRunFinalQuiescence {
  const activity = owner ? activityByOwner.get(owner) : undefined;
  if (!activity?.engaged) {
    return "unavailable";
  }
  return activity.activeControls > 0 ||
    activity.unsettledBridgeEntries > 0 ||
    activity.parkedSnapshots > 0
    ? "non_quiescent"
    : "quiescent";
}

export function discardCodeModeRunActivity(owner: CodeModeActivityOwner | undefined): void {
  if (owner) {
    activityByOwner.delete(owner);
  }
}
