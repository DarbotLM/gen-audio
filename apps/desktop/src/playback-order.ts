/** Keep a shuffled pass stable so Previous retraces Next. */
export class PlaybackOrder {
  shuffle = false;
  repeat: "off" | "all" | "one" = "off";
  private members: string[] = [];
  private order: string[] = [];

  toggleShuffle(): void {
    this.shuffle = !this.shuffle;
    this.members = [];
  }

  cycleRepeat(): void {
    this.repeat = this.repeat === "off" ? "all" : this.repeat === "all" ? "one" : "off";
  }

  target(ids: string[], current: string, action: "previous" | "next" | "ended"): string | undefined {
    if (!ids.includes(current)) return;
    if (action === "ended") {
      if (this.repeat === "one") return current;
      // Keep a single audition finite unless the user chose a queue mode.
      if (!this.shuffle && this.repeat === "off") return;
    }
    if (ids.length !== this.members.length || ids.some((id, i) => id !== this.members[i])) {
      this.members = ids.slice();
      this.order = ids.slice();
      if (this.shuffle) {
        this.order = [current, ...ids.filter(id => id !== current)];
        for (let i = this.order.length - 1; i > 1; i--) {
          const j = 1 + Math.floor(Math.random() * i);
          [this.order[i], this.order[j]] = [this.order[j], this.order[i]];
        }
      }
    }
    const next = this.order.indexOf(current) + (action === "previous" ? -1 : 1);
    if (action === "ended" && next === ids.length && this.repeat === "off") return;
    return this.order[(next + ids.length) % ids.length];
  }
}
