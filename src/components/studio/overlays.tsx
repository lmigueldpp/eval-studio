'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Search } from '@/components/ui-primitives';
import { ApiClientError } from '@/lib/api-client';
import { useStudio } from './studio-provider';

interface IntakeRowError { rowNumber: number; field?: string; message: string; }

let handoffTriggerElement: HTMLElement | null = null;

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function trapDialogTabKey(event: ReactKeyboardEvent<HTMLElement>, container: HTMLElement | null) {
  if (event.key !== 'Tab' || !container) return;
  const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  if (focusables.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault();
      last?.focus();
    }
  } else if (active === last || !container.contains(active)) {
    event.preventDefault();
    first?.focus();
  }
}

function parseIntakeErrors(details: unknown): IntakeRowError[] {
  if (!Array.isArray(details)) return [];
  const list: IntakeRowError[] = [];
  for (const item of details) {
    if (typeof item === 'object' && item !== null && 'message' in item && typeof item.message === 'string') {
      list.push({
        rowNumber: 'rowNumber' in item && typeof item.rowNumber === 'number' ? item.rowNumber : 0,
        ...('field' in item && typeof item.field === 'string' ? { field: item.field } : {}),
        message: item.message,
      });
    }
  }
  return list;
}

function CommandPaletteDialog() {
  const { state, actions } = useStudio();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipRestoreRef = useRef(false);

  useEffect(() => {
    handoffTriggerElement = null;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    previousFocusRef.current = previousFocus;
    inputRef.current?.focus();
    return () => {
      if (!skipRestoreRef.current && previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  const close = useCallback(() => actions.setCommandPaletteOpen(false), [actions]);
  const commands = [
    {
      id: 'run-eval',
      label: state.isRunning
        ? `Run Evaluation (${state.mode.toUpperCase()} Mode · Running)`
        : `Run Evaluation (${state.mode.toUpperCase()} Mode)`,
      hint: state.isRunning ? 'RUNNING' : 'EXEC',
      disabled: state.isRunning,
      run: () => {
        if (state.isRunning) return;
        close();
        void actions.startRun();
      },
    },
    {
      id: 'toggle-mode',
      label: `Switch Mode to ${state.mode === 'demo' ? 'GEMINI' : 'DEMO'}`,
      hint: 'MODE',
      disabled: state.isRunning,
      run: () => {
        if (state.isRunning) return;
        actions.setMode(state.mode === 'demo' ? 'gemini' : 'demo');
        close();
      },
    },
    {
      id: 'open-intake',
      label: 'Open Dataset Intake Modal',
      hint: 'CSV/JSONL',
      disabled: false,
      run: () => {
        handoffTriggerElement = previousFocusRef.current;
        skipRestoreRef.current = true;
        close();
        actions.setIntakeOpen(true);
      },
    },
    {
      id: 'seed-dataset',
      label: 'Seed 18-Row Enterprise RAG Dataset',
      hint: 'SEED',
      disabled: false,
      run: () => { close(); void actions.seedDataset(); },
    },
    ...(['pipeline', 'queue', 'rubric', 'audit'] as const).map((view, idx) => ({
      id: `view-${view}`,
      label: `Jump to 0${idx + 1} ${view.toUpperCase()}`,
      hint: `KEY ${idx + 1}`,
      disabled: false,
      run: () => { actions.setActiveView(view); close(); },
    })),
    {
      id: 'toggle-stream',
      label: state.streamCollapsed ? 'Expand Live Row Stream' : 'Collapse Live Row Stream',
      hint: 'PANEL',
      disabled: false,
      run: () => { actions.toggleStreamCollapsed(); close(); },
    },
  ];

  const needle = query.trim().toLowerCase();
  const visible = needle ? commands.filter((c) => c.label.toLowerCase().includes(needle) || c.hint.toLowerCase().includes(needle)) : commands;
  const safeIndex = visible.length === 0 ? -1 : Math.min(activeIndex, visible.length - 1);
  const activeOptionId = safeIndex >= 0 && visible[safeIndex] ? `cmd-option-${visible[safeIndex].id}` : undefined;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      trapDialogTabKey(event, dialogRef.current);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (visible.length > 0) setActiveIndex((prev) => (Math.min(prev, visible.length - 1) + 1) % visible.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (visible.length > 0) setActiveIndex((prev) => (Math.min(prev, visible.length - 1) - 1 + visible.length) % visible.length);
    } else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
      const selected = safeIndex >= 0 ? visible[safeIndex] : undefined;
      if (selected) {
        event.preventDefault();
        if (!selected.disabled) selected.run();
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-void/80 flex items-start justify-center p-4 pt-20" onClick={close}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cmd-palette-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        className="w-full max-w-lg border border-border-interactive bg-well rounded-ctrl shadow-2xl overflow-hidden"
      >
        <div className="h-[36px] px-3 border-b border-border-subtle bg-surface-1 flex items-center justify-between">
          <h2 id="cmd-palette-title" className="font-mono text-[12px] font-semibold tracking-wide uppercase text-text-peak">COMMAND PALETTE</h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close command palette"
            title="Close command palette (Esc)"
            className="h-[24px] px-2 border border-border-interactive rounded-ctrl font-mono text-[10px] tracking-label text-text-primary hover:border-border-active active:bg-surface-2 transition-colors"
          >
            ESC
          </button>
        </div>
        <div className="p-3 border-b border-border-subtle">
          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-text-muted pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={true}
              aria-controls="cmd-palette-listbox"
              aria-activedescendant={activeOptionId}
              aria-autocomplete="list"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActiveIndex(0); }}
              placeholder="Filter studio actions..."
              aria-label="Filter studio commands"
              className="w-full h-[32px] pl-8 pr-3 border border-border-interactive bg-void rounded-ctrl font-mono text-[12px] text-text-peak placeholder:text-text-muted"
            />
          </div>
        </div>
        <div
          id="cmd-palette-listbox"
          role="listbox"
          aria-label="Studio commands"
          className="max-h-[300px] overflow-y-auto studio-scroll divide-y divide-border-subtle"
        >
          {visible.length === 0 ? (
            <div className="p-4 font-mono text-[11px] text-text-secondary text-center">NO MATCHING COMMANDS</div>
          ) : (
            visible.map((cmd, idx) => {
              const isActive = idx === safeIndex;
              return (
                <button
                  key={cmd.id}
                  id={`cmd-option-${cmd.id}`}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  disabled={cmd.disabled}
                  aria-disabled={cmd.disabled}
                  data-active={isActive}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={cmd.run}
                  className={`w-full px-3 py-2 flex items-center justify-between text-left transition-colors ${isActive && !cmd.disabled ? 'bg-surface-2' : 'hover:bg-surface-hover'} disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:bg-transparent`}
                >
                  <span className="text-[12px] text-text-primary">{cmd.label}</span>
                  <span className="px-1.5 py-0.5 border border-border-interactive bg-surface-1 rounded-ctrl font-mono text-[10px] leading-none text-text-secondary tabular">{cmd.hint}</span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

export function CommandPalette() {
  const { state } = useStudio();
  if (!state.commandPaletteOpen) return null;
  return <CommandPaletteDialog />;
}

function DatasetIntakeDialog() {
  const { actions } = useStudio();
  const [name, setName] = useState('');
  const [format, setFormat] = useState<'csv' | 'jsonl'>('csv');
  const [content, setContent] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorSummary, setErrorSummary] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<IntakeRowError[]>([]);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const previousFocus =
      handoffTriggerElement ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    handoffTriggerElement = null;
    nameInputRef.current?.focus();
    return () => {
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  const close = useCallback(() => {
    actions.setIntakeOpen(false);
  }, [actions]);

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setContent(await file.text());
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.jsonl')) setFormat('jsonl');
    else if (lower.endsWith('.csv')) setFormat('csv');
    if (!name.trim()) setName(file.name.replace(/\.(csv|jsonl)$/i, ''));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorSummary(null); setRowErrors([]); setSubmitting(true);
    try {
      await actions.submitDatasetUpload({ name, format, content });
      actions.setIntakeOpen(false);
    } catch (err) {
      if (err instanceof ApiClientError) { setErrorSummary(err.message); setRowErrors(parseIntakeErrors(err.details)); }
      else setErrorSummary(err instanceof Error ? err.message : 'Dataset upload failed');
    } finally { setSubmitting(false); }
  };

  const handleSeed = async () => {
    setSubmitting(true); setErrorSummary(null); setRowErrors([]);
    try { await actions.seedDataset(); actions.setIntakeOpen(false); }
    catch (err) { setErrorSummary(err instanceof Error ? err.message : 'Failed to seed default dataset'); }
    finally { setSubmitting(false); }
  };

  return (
    <div className="fixed inset-0 z-50 bg-void/80 flex items-center justify-center p-4" onClick={close}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="intake-modal-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => trapDialogTabKey(e, dialogRef.current)}
        className="w-full max-w-xl border border-border-interactive bg-well rounded-ctrl shadow-2xl overflow-hidden"
      >
        <div className="h-[36px] px-3 border-b border-border-subtle bg-surface-1 flex items-center justify-between">
          <h2 id="intake-modal-title" className="font-mono text-[12px] font-semibold tracking-wide uppercase text-text-peak">DATASET INTAKE · FAIL-CLOSED SCHEMA VALIDATOR</h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close dataset intake modal"
            title="Close dataset intake modal (Esc)"
            className="h-[24px] px-2 border border-border-interactive rounded-ctrl font-mono text-[10px] tracking-label text-text-primary hover:border-border-active active:bg-surface-2 transition-colors"
          >
            ESC
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-4 flex flex-col gap-3">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="flex-1">
              <label htmlFor="intake-dataset-name" className="block font-mono text-[10px] uppercase tracking-label text-text-secondary mb-1">DATASET NAME</label>
              <input
                ref={nameInputRef}
                id="intake-dataset-name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Support Eval Batch Q4"
                className="w-full h-[32px] px-3 border border-border-interactive bg-void rounded-ctrl text-[12px] text-text-peak placeholder:text-text-muted"
              />
            </div>
            <div>
              <span className="block font-mono text-[10px] uppercase tracking-label text-text-secondary mb-1">FORMAT</span>
              <div role="group" aria-label="Dataset format" className="inline-flex border border-border-interactive bg-void rounded-ctrl p-0.5 h-[32px]">
                {(['csv', 'jsonl'] as const).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    aria-pressed={format === fmt}
                    onClick={() => setFormat(fmt)}
                    className={`px-3 font-mono text-[10px] uppercase tracking-label rounded-ctrl transition-colors ${
                      format === fmt
                        ? 'bg-surface-2 text-text-peak border border-border-active'
                        : 'border border-transparent text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    {fmt}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div>
            <label htmlFor="intake-file" className="block font-mono text-[10px] uppercase tracking-label text-text-secondary mb-1">IMPORT FILE (.CSV OR .JSONL)</label>
            <input
              id="intake-file"
              type="file"
              accept=".csv,.jsonl"
              onChange={(e) => void handleFileChange(e)}
              className="block w-full font-mono text-[11px] text-text-primary file:mr-3 file:h-[28px] file:px-2.5 file:border file:border-border-interactive file:bg-surface-1 file:text-text-primary file:rounded-ctrl file:font-mono file:text-[10px] file:cursor-pointer hover:file:border-border-active"
            />
          </div>
          <div>
            <label htmlFor="intake-content" className="block font-mono text-[10px] uppercase tracking-label text-text-secondary mb-1">PAYLOAD (REQUIRED: external_row_id, input_text, context_text, model_output)</label>
            <textarea
              id="intake-content"
              required
              rows={6}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={format === 'csv' ? 'external_row_id,input_text,context_text,model_output\nROW-101,Question?,Policy context.,Grounded answer.' : '{"external_row_id":"ROW-101","input_text":"Question?","context_text":"Policy context.","model_output":"Grounded answer."}'}
              className="w-full p-3 border border-border-interactive bg-void rounded-ctrl font-mono text-[12px] text-text-peak placeholder:text-text-muted"
            />
          </div>
          {errorSummary && (
            <div role="alert" className="border border-text-peak bg-surface-1 rounded-ctrl p-3 max-h-[140px] overflow-y-auto studio-scroll">
              <div className="font-mono text-[10px] font-bold uppercase text-text-peak">◆ {errorSummary}</div>
              {rowErrors.length > 0 && (
                <ul className="mt-1.5 space-y-1 font-mono text-[10px] text-text-primary">
                  {rowErrors.map((err, idx) => <li key={`${err.rowNumber}-${err.field ?? 'row'}-${idx}`}>ROW {err.rowNumber}{err.field ? ` [${err.field}]` : ''}: {err.message}</li>)}
                </ul>
              )}
            </div>
          )}
          <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleSeed()}
              className="h-[32px] px-3 border border-border-interactive bg-surface-1 hover:border-border-active active:bg-surface-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-primary disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
            >
              SEED 18-ROW DATASET
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={close}
                className="h-[32px] px-3 border border-border-interactive bg-void hover:border-border-active active:bg-surface-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-secondary transition-colors"
              >
                CANCEL
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="h-[32px] px-3 bg-text-peak text-void rounded-ctrl font-mono text-[10px] font-bold uppercase tracking-label hover:bg-text-primary active:brightness-95 disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
              >
                {submitting ? 'VALIDATING...' : 'UPLOAD DATASET'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

export function DatasetIntakeModal() {
  const { state } = useStudio();
  if (!state.intakeOpen) return null;
  return <DatasetIntakeDialog />;
}
