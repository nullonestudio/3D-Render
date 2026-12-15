import { describe, it, expect, vi } from 'vitest';
import { CommandStack, Command } from './commands';

function counterCommand(state: { v: number }, delta: number, description = `add ${delta}`): Command {
  return {
    description,
    execute: () => { state.v += delta; },
    undo: () => { state.v -= delta; },
  };
}

describe('CommandStack', () => {
  it('executes, undoes and redoes in order', () => {
    const stack = new CommandStack();
    const state = { v: 0 };
    stack.execute(counterCommand(state, 1));
    stack.execute(counterCommand(state, 10));
    expect(state.v).toBe(11);

    expect(stack.undo()).toBe(true);
    expect(state.v).toBe(1);
    expect(stack.undo()).toBe(true);
    expect(state.v).toBe(0);
    expect(stack.undo()).toBe(false);

    expect(stack.redo()).toBe(true);
    expect(stack.redo()).toBe(true);
    expect(stack.redo()).toBe(false);
    expect(state.v).toBe(11);
  });

  it('drops the redo branch when a new command is executed after undo', () => {
    const stack = new CommandStack();
    const state = { v: 0 };
    stack.execute(counterCommand(state, 1));
    stack.execute(counterCommand(state, 2));
    stack.undo();
    stack.execute(counterCommand(state, 100));
    expect(stack.canRedo).toBe(false);
    expect(state.v).toBe(101);
  });

  it('caps history at 50 entries and keeps the newest', () => {
    const stack = new CommandStack();
    const state = { v: 0 };
    for (let i = 0; i < 60; i++) stack.execute(counterCommand(state, 1));
    let undos = 0;
    while (stack.undo()) undos++;
    expect(undos).toBe(50);
    expect(state.v).toBe(10);
  });

  it('exposes labels and notifies listeners', () => {
    const stack = new CommandStack();
    const listener = vi.fn();
    stack.onChange(listener);
    const state = { v: 0 };

    expect(stack.undoLabel).toBeNull();
    stack.execute(counterCommand(state, 1, 'Move model'));
    expect(stack.undoLabel).toBe('Move model');
    stack.undo();
    expect(stack.redoLabel).toBe('Move model');
    stack.clear();
    expect(stack.canUndo || stack.canRedo).toBe(false);
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
