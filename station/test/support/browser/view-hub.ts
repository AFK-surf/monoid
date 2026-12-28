// Who watches and who drives a browser tab, as far as the agent's hold on it asks (`AgentHoldHub`): the views on each, in
// the order they came.
import type { AgentHoldHub } from "./agent-hold.ts";

type View = { name: string; control: boolean; agent?: boolean; taken?: boolean; tell(state: Record<string, unknown>): void };

export class ViewHub implements AgentHoldHub {
  readonly #views = new Map<string, Set<View>>();

  people(id: string) {
    return { views: [...(this.#views.get(id) ?? [])].map(({ name, control, agent }) => ({ name, control, ...(agent ? { agent } : {}) })) };
  }

  hasTakenView(id: string): boolean {
    return [...(this.#views.get(id) ?? [])].some((v) => v.control && !v.agent && v.taken === true);
  }

  /// A person's view that did not take the control only watches while an agent works.
  yieldToAgent(id: string): number {
    const passive = [...(this.#views.get(id) ?? [])].filter((v) => v.control && !v.agent && !v.taken);
    for (const v of passive) v.control = false;
    return passive.length;
  }

  join(id: string, view: View): () => void {
    const on = this.#views.get(id) ?? new Set<View>();
    this.#views.set(id, on);
    on.add(view);
    return () => void on.delete(view);
  }
}
