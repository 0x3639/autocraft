// The words maintainers use on every surface, in one list: the commands, the answer words, the yes-words, the weight words
// and the registered controls. The parser reads its words from here, and Help, Discord help and the agent's tool
// descriptions are generated from it. Text is stored as translation keys (tk) and shown through t(). Plain data; the
// dashboard bundle loads it too.
import { tk } from "../i18n/index.ts";
import { WEIGHT_NORMAL, WEIGHT_WORDS, type Control, type Entry, type WeightWord } from "./parsed.ts";

export type CommandWord = "review" | "fix-up" | "implement" | "plan" | "merge" | "drop" | "fix" | "ask-author" | "backlog" | "close" | "hold" | "resume" | "take" | "release" | "autorepin" | "ignore";

export type CommandDef = {
  word: CommandWord;
  /** As Help writes it, with its argument. */
  usage: string;
  /** Other spellings the parser accepts, lower case. */
  aliases: readonly string[];
  /** The entry it starts at on an item nobody started; null for words that start nothing. */
  entry: Entry | null;
  /** Only in an answer to a started item: it names parts of the plan. */
  answer?: boolean;
  /** One line for lists and tool descriptions. */
  short: string;
  /** What it does, for Help. */
  does: string;
  /** When AutoCraft comes back to a person afterwards. */
  back: string;
  /** The example every surface shows. */
  example: string;
  /** Listed under "More commands" in Help. */
  more?: boolean;
};

export const COMMANDS: readonly CommandDef[] = [
  {
    word: "review", usage: "review", aliases: ["review again", "take a look", "take a look at", "have a look", "have a look at"], entry: "review",
    short: tk("Start at Review."),
    does: tk("Reviews the pull request. On an issue, reviews the issue against the code and recommends implement, close, ask the reporter or backlog. On a started item, reviews it again and withdraws its merge approval; review and merge keeps the approval."),
    back: tk("When the review is done, with one recommendation. If the merge is approved: only at a blocker."),
    example: "review",
  },
  {
    word: "fix-up", usage: "fix-up", aliases: ["fixup", "fix up"], entry: "fixup",
    short: tk("Start at Fix-up: fix what the review found."),
    does: tk("With findings listed, plans every one nobody dropped and fixes them. With nothing found yet, a full review runs first. Without a merge approval, AutoCraft fixes what it finds, apart from code that belongs upstream, and comes back with one recommendation. With merge, it makes the blocking and recommended fixes, the other findings become follow-ups, and it merges on green CI. fix alone means the same."),
    back: tk("When the work is done, with one recommendation. If the merge is approved: only at a blocker."),
    example: "fix-up and merge",
  },
  {
    word: "implement", usage: "implement", aliases: [], entry: "implement",
    short: tk("Start at Implement (issues)."),
    does: tk("Issues only. Follows the issue's plan, or writes the plan first, then writes the change and its tests in a new pull request, and reviews and fixes it. Words after a colon are the implementation's instructions: implement: store it per document. review and implement reviews the issue first, plans it and implements it without stopping when the review recommends that; any other recommendation comes back to you."),
    back: tk("When the pull request's review is done, with one recommendation. If the merge is approved: only at a blocker. With review and implement, also when the issue review recommends something other than implementing."),
    example: "implement",
  },
  {
    word: "plan", usage: "review and plan", aliases: [], entry: "review",
    short: tk("Review an issue, plan its implementation and come back with the plan."),
    does: tk("Issues only. Reviews the issue against the code, and when the review recommends implementing it, writes the implementation plan: the approach, the files to change, the tests, the risks and the size. Reply yes or implement to build it as planned, implement and merge to also approve the merge, or reply with changes to the plan in your own words: the plan is written again and comes back. review and plan and merge also approves the merge: the plan still comes back, and a yes implements and merges it. implement follows the issue's plan, or writes one first and goes on without stopping."),
    back: tk("With the plan. If the review recommends something other than implementing, with that recommendation."),
    example: "review and plan",
  },
  {
    word: "merge", usage: "merge", aliases: ["merge queue", "merge-queue", "mergequeue", "land", "ship"], entry: "merge",
    short: tk("Approve the merge once the fixes are done; on a pull request nobody started, the merge queue."),
    does: tk("Approves the merge once any outstanding fixes or implementation are done, with no full review; review and merge approves it if the full review finds no blocker, once its recommended fixes are done. AutoCraft makes the fixes and merges on green CI. On a started item the steps stay the same and end in a merge; on an open recommendation, it runs the recommendation, then merges. A pull request nobody started goes straight to the merge queue, with no full review: a final check of the code runs while CI runs."),
    back: tk("Only at a blocker."),
    example: "merge",
  },
  {
    word: "drop", usage: "drop <part>", aliases: ["skip", "leave out"], entry: null, answer: true,
    short: tk("Remove a finding or change from the plan."),
    does: tk("Leaves one finding or change out, named by its number or by words from its title. Words that match no part or several parts run nothing."),
    back: tk("As the plan said before."),
    example: "drop 2",
  },
  {
    word: "fix", usage: "fix <part or instructions>", aliases: [], entry: null, answer: true,
    short: tk("Fix the named findings, or do what your words after fix say and merge."),
    does: tk("Fixes the named findings or changes, by number or by words from the title. Words that match no part are your instructions: a model does what they say in the pull request's workspace, in any file but the protected ones and with no limit on changed lines, and its push passes the same checks as every push. On an item approved for merge, AutoCraft then merges on green CI. Instructions can also follow review, fix-up, implement or merge after a colon; after implement they are the implementation's instructions: implement: store it per document. Add don't merge or review only to have the work come back to you with one recommendation. With no part and no instructions, fix is fix-up."),
    back: tk("With instructions: a reply when the work is done; on an item approved for merge, only at a blocker. With parts: as the plan said before."),
    example: "fix the export normals and add a test for empty meshes",
  },
  {
    word: "ask-author", usage: "ask author [<your words for the author>]", aliases: ["ask the author"], entry: null,
    short: tk("Ask the pull request's author to finish or fix it, and wait for their push."),
    does: tk("Posts one comment to the author with what the review found and the fixes it lists, and your own words when you add them. AutoCraft runs nothing on the pull request until the author pushes; it then reviews the new commits. A comment by the author without a push keeps it waiting. Any command replaces the wait."),
    back: tk("When the review of the author's new commits is done, with one recommendation. If the merge is approved: only at a blocker."),
    example: "ask author to wire the group editor into the tab bar",
  },
  {
    word: "backlog", usage: "backlog", aliases: ["park"], entry: null,
    short: tk("Keep it open, with no work planned."),
    does: tk("The item stays open with nothing planned and leaves the active lists."),
    back: tk("Never; send any command to start it again."),
    example: "backlog",
  },
  {
    word: "close", usage: "close [as completed | as not planned | as duplicate of <item>]", aliases: [], entry: null,
    short: tk("Close the item."),
    does: tk("Closes the issue or pull request on GitHub as you, with a short comment. The reason is optional: completed, not planned, or the item it duplicates. Nothing more runs."),
    back: tk("Never."),
    example: "close as duplicate of #12",
  },
  {
    word: "hold", usage: "hold", aliases: ["stop", "pause", "wait", "halt", "hold on", "hold off", "on hold", "not yet", "not now", "don't merge yet", "dont merge yet", "do not merge yet"], entry: null,
    short: tk("End all work on the item, and keep off it until someone resumes it."),
    does: tk("Ends every step at once and takes the item out of its batch. AutoCraft keeps off it, whether anyone started it or not, and shows who holds it. stop, pause, wait and not yet mean the same."),
    back: tk("Never; resume or yes goes on, and any other command starts again."),
    example: "hold",
  },
  {
    word: "resume", usage: "resume", aliases: ["carry on", "unpause"], entry: null,
    short: tk("Go on with a held item."),
    does: tk("Goes on with a held item where it was, with its merge approval, now in your name. yes and continue do the same. If the author pushed commits meanwhile, AutoCraft reviews them first. An item nobody started goes back to how it was."),
    back: tk("As the plan said before the hold."),
    example: "resume",
  },
  {
    word: "take", usage: "take", aliases: ["run on my task runner", "take on my task runner"], entry: null,
    short: tk("Make an item the automatic rule started yours."),
    does: tk("On an item the automatic merge rule started, you become the person who started it, and a merge approval the rule gave becomes yours: its questions reach you and no repository switch pauses its work. Items a person started refuse it."),
    back: tk("As the plan said before."),
    example: "take",
    more: true,
  },
  {
    word: "release", usage: "release", aliases: ["release my task runner"], entry: null,
    short: tk("Clear what was started on the item."),
    does: tk("Clears the item's start, merge approval, hold and queued work, and ends the work that runs: the item is Not started again."),
    back: tk("Never; send any command to start it again."),
    example: "release",
    more: true,
  },
  {
    word: "autorepin", usage: "autorepin <pull request> [via <branch>]", aliases: ["auto-repin", "auto repin"], entry: null,
    short: tk("Repin this pull request's Cargo dependencies on another pull request once that one merges."),
    does: tk("Waits for the named pull request of a tracked repository to merge, then repins this pull request's Cargo dependencies on it to the merge commit, or with via, to the first commit of that branch that holds it, and rebuilds the lockfile. autorepin off ends the autorepins people asked for on this pull request, waiting or running. AutoCraft does the same by itself for a merged pull request the head pins."),
    back: tk("Never."),
    example: "autorepin photocraft#812",
    more: true,
  },
  {
    word: "ignore", usage: "ignore <pull request>", aliases: [], entry: null,
    short: tk("Go on without waiting for a pull request the description names."),
    does: tk("This pull request stops waiting for the named pull request of another repository: for good when its description says it depends on it, and while the head stays as it is when Cargo.toml pins it. A new push that still pins it waits again."),
    back: tk("As the plan said before."),
    example: "ignore lib#212",
    more: true,
  },
];

/**
 * `ask <question>`: a question about the item, answered in words where it was asked; it runs no command. Not a workflow command, so
 * the parser leaves it to askedQuestion (parse.ts); `ask author` stays that command. Help lists it after the workflow commands.
 */
export const ASK: Omit<CommandDef, "word" | "entry"> & { word: "ask"; entry: null } = {
  word: "ask", usage: "ask <question>", aliases: [], entry: null,
  short: tk("Ask the model about the item; it answers where you asked and changes nothing."),
  does: tk("A model reads the item, its discussion and its code, and answers in the same place: a reply on GitHub or Discord, or the item's chat. Everyone who can see the item can read the answer. It changes nothing; it may recommend a command, which runs only when someone sends it. It runs on your own Task Runner, else on a free Interactive slot of a maintainer who opted in."),
  back: tk("With the answer."),
  example: "ask why does the preview lose the alpha channel?",
};

export type HelpCommand = CommandDef | typeof ASK;
/** Every command as Help lists it: the workflow commands, then ask. */
export const HELP_COMMANDS: readonly HelpCommand[] = [...COMMANDS, ASK];

/** The words that mean a hold, lower case. */
export const HOLD_WORDS: readonly string[] = COMMANDS.filter((c) => c.word === "hold").flatMap((c) => [c.word, ...c.aliases]);

/** Answers that run the open recommendation as it stands, lower case and without punctuation. */
export const YES_WORDS: readonly string[] = [
  "yes", "y", "yep", "yeah", "yup", "ok", "okay", "approve", "approved", "lgtm", "looks good", "looks good to me", "looks great", "go", "go ahead", "go for it", "sounds good", "do it", "ship it", "proceed", "continue",
];
/** Words a yes may carry after it without changing it: "yes please", "lgtm, thanks". */
export const YES_TRAILERS: readonly string[] = ["please", "thanks", "thank you", "thx"];

export const WEIGHT_HELP: readonly { word: string; weight: string }[] = [
  { word: "urgent", weight: tk("10, first in every queue") },
  { word: "high", weight: "8" },
  { word: tk("(none)"), weight: tk("5, normal") },
  { word: "low", weight: "2" },
  { word: "weight <1-10>", weight: tk("an exact value") },
];

/** The word a weight shows as; the normal weight shows nothing. */
export function weightWord(w: number | null | undefined): string | null {
  if (w == null || w === WEIGHT_NORMAL) return null;
  const word = (Object.keys(WEIGHT_WORDS) as WeightWord[]).find((k) => WEIGHT_WORDS[k] === w);
  return word ?? `weight ${w}`;
}

export type ControlDef = { control: Control; name: string; short: string };

/** State changes panels need beyond the command words; each is a registered command, so the agent can do it too. */
export const CONTROLS: readonly ControlDef[] = [
  { control: "resume-breaker", name: tk("Resume"), short: tk("Resume a step its circuit breaker paused.") },
  { control: "release-outside", name: tk("Release"), short: tk("Release an outside author's held items.") },
  { control: "set-automatic", name: tk("Automatic"), short: tk("Turn automatic work on a repository on or off.") },
  { control: "runner-settings", name: tk("Task Runner settings"), short: tk("Choose what your Task Runner takes.") },
];

export const ENTRY_LABEL: Record<Entry, string> = {
  review: tk("Review"),
  fixup: tk("Fix-up"),
  implement: tk("Implement"),
  merge: tk("Merge queue"),
};

/** The command a word or alias names, or null. `text` is lower case with single spaces. */
export function commandOf(text: string): CommandDef | null {
  return COMMANDS.find((c) => c.word === text || c.aliases.includes(text)) ?? null;
}
