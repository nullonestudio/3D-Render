export interface Command {
  execute(): void;
  undo(): void;
  description: string;
}

export class CommandStack {
  private _stack: Command[] = [];
  private _pointer = -1;
  private _maxSize = 50;

  execute(cmd: Command): void {
    this._stack.splice(this._pointer + 1);
    cmd.execute();
    this._stack.push(cmd);
    if (this._stack.length > this._maxSize) {
      this._stack.shift();
    } else {
      this._pointer++;
    }
    this._emit();
  }

  undo(): boolean {
    if (this._pointer < 0) return false;
    this._stack[this._pointer].undo();
    this._pointer--;
    this._emit();
    return true;
  }

  redo(): boolean {
    if (this._pointer >= this._stack.length - 1) return false;
    this._pointer++;
    this._stack[this._pointer].execute();
    this._emit();
    return true;
  }

  /** Drop history, e.g. on new import (old commands reference disposed objects). */
  clear(): void {
    this._stack = [];
    this._pointer = -1;
    this._emit();
  }

  /** Notified after every execute / undo / redo / clear (drives toolbar button state). */
  onChange(fn: () => void): () => void {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  /** Description of the command that undo() would revert. */
  get undoLabel(): string | null {
    return this._pointer >= 0 ? this._stack[this._pointer].description : null;
  }

  get redoLabel(): string | null {
    return this._pointer < this._stack.length - 1 ? this._stack[this._pointer + 1].description : null;
  }

  private _listeners = new Set<() => void>();
  private _emit(): void {
    this._listeners.forEach(l => l());
  }

  get canUndo(): boolean { return this._pointer >= 0; }
  get canRedo(): boolean { return this._pointer < this._stack.length - 1; }
}

export const commandStack = new CommandStack();
