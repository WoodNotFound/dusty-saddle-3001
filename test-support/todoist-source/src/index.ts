// The example of docs/source-plugins.md. It is tested here and never published.
import type {
  AthenaPlugin,
  PluginManifest,
  SourceAccount,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { SourceSignInNeeded } from "@phi-ai/athena-plugin-sdk/errors";
import manifest from "../athena-plugin.json";

/** https://developer.todoist.com/api/v1/ */
const API = "https://api.todoist.com/api/v1";

/** What is used here of a task. */
interface Task {
  id: string;
  project_id: string;
  /** Todoist does not always know. */
  added_by_uid: string | null;
  content: string;
  description: string;
  due: { date: string; is_recurring: boolean } | null;
}

export const plugin: AthenaPlugin = {
  manifest: manifest as unknown as PluginManifest,
  activate(api) {
    // One for each action in athena-plugin.json, by its name there. There is no
    // `revoke`: only the person can withdraw a personal token, in Todoist.
    api.sources.register("todoist", {
      async identify(account, { signal }) {
        const me = await ask(account, "/user", { signal });
        return { id: me.id, name: me.email };
      },
      actions: {
        async find_tasks(
          { filter, cursor }: { filter: string; cursor?: string },
          { account, signal },
        ) {
          const query = new URLSearchParams({ query: filter, limit: "20" });
          if (cursor) query.set("cursor", cursor);
          const page: { results: Task[]; next_cursor: string | null } = await ask(
            account,
            `/tasks/filter?${query}`,
            { signal },
          );
          // One task without an actor, and Athena would withhold them all.
          const tasks = page.results.filter((task) => task.added_by_uid).map(shown);
          // The tasks come last: a long answer is cut at its end.
          return {
            data: {
              nextCursor: page.next_cursor,
              leftOut: page.results.length - tasks.length,
              tasks,
            },
          };
        },
        async add_task(
          { title, description, due }: { title: string; description?: string; due?: string },
          { account, signal },
        ) {
          const task = {
            content: title,
            description,
            ...(due && { due_string: due, due_lang: "en" }),
          };
          // Without a project it goes to the Inbox. So `reachesOthers` is false.
          const added = await ask(account, "/tasks", {
            method: "POST",
            body: JSON.stringify(task),
            signal,
          });
          return { data: shown(added) };
        },
        async complete_task({ taskId }: { taskId: string }, { account, signal }) {
          await ask(account, `/tasks/${taskId}/close`, { method: "POST", signal });
          return { data: { id: taskId, completed: true } };
        },
      },
    });
  },
};

/** What the model needs of a task, by the names that `investigation` has. */
const shown = (task: Task) => ({
  id: task.id,
  url: `https://app.todoist.com/app/task/${task.id}`,
  projectId: task.project_id,
  addedBy: task.added_by_uid,
  title: task.content,
  description: task.description,
  due: task.due?.date ?? null,
  repeats: task.due?.is_recurring ?? false,
});

/** What Todoist answers, or nothing when it only says that it is done. */
async function ask(account: SourceAccount, path: string, init: RequestInit): Promise<any> {
  const mayBeDone = init.method
    ? " It may have been done all the same: look before trying again."
    : "";
  // Without the error itself: one of `json()` repeats what was answered.
  const lost = (): never => {
    init.signal?.throwIfAborted();
    throw new Error(`Todoist could not be reached, or its answer could not be read.${mayBeDone}`);
  };
  const response = await fetch(API + path, {
    ...init,
    headers: {
      authorization: `Bearer ${account.fields.apiToken}`,
      ...(init.body && { "content-type": "application/json" }),
    },
    // The token is for this address alone.
    redirect: "error",
  }).catch(lost);
  if (response.status === 401) throw new SourceSignInNeeded();
  if (!response.ok)
    throw new Error((await refusal(response)) + (response.status < 500 ? "" : mayBeDone));
  return response.status === 204 ? undefined : response.json().catch(lost);
}

/** Why Todoist refused, for the model to pass on. */
async function refusal(response: Response): Promise<string> {
  const { error, error_extra: more } = (await response.json().catch(() => null)) ?? {};
  if (response.status === 429)
    return `Todoist was asked too often. Try again ${more?.retry_after ? `in ${more.retry_after} seconds` : "later"}.`;
  const why = [error, more?.argument].filter(Boolean).join(": ");
  return `Todoist answered with status ${response.status}${why && ` (${why})`}.`;
}
