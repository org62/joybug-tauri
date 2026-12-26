import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { BookOpen, MousePointer2 } from 'lucide-react';
import { DockPanel, PanelToolbar, PanelBody } from '@/components/ui/panel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { EmptyState, STATE_ICON_CLASS } from '@/components/ui/empty-state';
import { architectureNames, armEncoding, displayedBytes, instructionSummaries, lookupInstruction } from '@/lib/instructionHelp';
import type { Architecture, ArmEncoding, EncodingSegment, Reference } from '@/lib/instructionHelp';
import type { HelpRow, InstructionHelpTarget } from '@/lib/instructionHelpTarget';
import intelNotice from '@/assets/instruction-help/x86.txt?raw';
import armNotice from '@/assets/instruction-help/arm64.txt?raw';
import decoderNotice from '@/assets/instruction-help/zydis.txt?raw';

const hex = (n: number, width = 2) => n.toString(16).toUpperCase().padStart(width, '0');
const range = (hi: number, lo: number) => hi === lo ? `[${lo}]` : `[${hi}:${lo}]`;
const heading = 'font-semibold text-foreground';

function X86Layout({ bytes, segments }: { bytes: number[]; segments: EncodingSegment[] }) {
  return <div className="space-y-2" data-testid="help-encoding">
    <div className="flex flex-wrap gap-1">
      {segments.map(s => <div className="rounded border px-1.5 py-1" key={s.offset}>
        <div className="font-mono font-semibold">{bytes.slice(s.offset, s.offset + s.size).map(b => hex(b)).join(' ')}</div>
        <div className="text-muted-foreground">{s.label}</div>
      </div>)}
    </div>
    {segments.some(s => s.bits.length) && <p className="text-muted-foreground">Fields: byte[high:low] = binary, counting bytes from 0.</p>}
    {segments.map(s => <div key={s.offset}>
      <p><span className={heading}>{s.size === 1 ? `Byte ${s.offset}` : `Bytes ${s.offset}–${s.offset + s.size - 1}`} · {s.label}</span> — {s.detail}</p>
      {s.bits.map(b => {
        const binary = bytes[b.byteOffset].toString(2).padStart(8, '0').slice(7 - b.high, 8 - b.low);
        return <p className="pl-2 text-muted-foreground" key={`${b.byteOffset}:${b.high}`}>
          <code className="text-foreground">{b.label} {b.byteOffset}{range(b.high, b.low)} = {binary}</code> · {b.detail}
        </p>;
      })}
    </div>)}
  </div>;
}

const fieldNames: Record<string, string> = {
  Rd: 'destination register', Rn: 'first source or address register', Rm: 'second source register',
  Rt: 'transfer register', Rt2: 'second transfer register', immZ: 'unsigned immediate',
  immS: 'signed immediate', relS: 'relative offset', cond: 'condition',
};

function ArmLayout({ layout }: { layout: ArmEncoding | null }) {
  if (!layout) return <p>Layout unavailable</p>;
  const { word, fields, candidates } = layout;
  return <div className="space-y-1" data-testid="help-encoding">
    <p>Word <code>0x{hex(word, 8)}</code> · bits 31 → 0</p>
    <p className="font-mono">{word.toString(2).padStart(32, '0').match(/.{4}/g)?.join(' ')}</p>
    {fields ? <>
      <p className="text-muted-foreground">Fixed mask <code>0x{hex(candidates[0].mask!, 8)}</code> · raw field values</p>
      {fields.map(f => <p key={f.low}>
        <code>{range(f.high, f.low)} {f.name} = {f.value}</code>
        {fieldNames[f.name] && ` · ${fieldNames[f.name]}`}
        {f.condition && ` ${f.condition}`}
        {fields.some(other => other !== f && other.name === f.name) && ` · ${f.name}${range(f.from + f.high - f.low, f.from)}`}
      </p>)}
    </> : candidates.length ? <>
      <p>Multiple possible layouts. Candidate patterns:</p>
      {candidates.map((c, i) => <p key={i} className="font-mono">{c.syntax} · {c.pattern}</p>)}
    </> : <p>Layout unavailable</p>}
  </div>;
}

function Forms({ reference, arch }: { reference: Reference; arch: Architecture }) {
  return <div className="space-y-2">
    {reference.meanings.map(group => <div key={group.summary}>
      <p className="font-medium">{group.summary}</p>
      {group.forms.map((form, i) => <div className="border-b py-1 font-mono" key={i}>
        <div>{form.syntax}</div>
        {form.arrangement && <div>{form.arrangement}</div>}
        <div className="text-muted-foreground">{form.pattern}{form.extension && ` · ${form.extension}`}</div>
      </div>)}
    </div>)}
    <p className="text-muted-foreground">{arch === 'Arm64'
      ? 'Patterns run from bit 31 to bit 0. Names mark variable fields; 0 and 1 mark fixed bits.'
      : 'Hex = opcode bytes. o16/32/64 = operand size; +r = register in opcode; /r = ModR/M operands; /digit = fixed reg field. ib/iw/id/iq = 1/2/4/8 immediate bytes. For relative branches cb/cw/cd are offsets; for far pointers cd/cp are segment:offset (16:16/16:32). VEX, EVEX, XOP and MVEX describe prefix fields.'}</p>
  </div>;
}

function useReference(arch: Architecture, query: string) {
  const [answer, setAnswer] = useState<{ arch: Architecture; query: string; reference: Reference | null }>();
  useEffect(() => {
    if (!query) return;
    let active = true;
    const done = (reference: Reference | null) => { if (active) setAnswer({ arch, query, reference }); };
    void lookupInstruction(arch, query).then(done, () => done(null));
    return () => { active = false; };
  }, [arch, query]);
  return answer?.arch === arch && answer.query === query ? answer.reference : undefined;
}

function useSegments(target: InstructionHelpTarget, arch: Architecture, bytes?: string) {
  const [result, setResult] = useState<{ target: InstructionHelpTarget; arch: Architecture; bytes: string; segments: EncodingSegment[] | null }>();
  useEffect(() => {
    if (!bytes || arch === 'Arm64') return;
    let active = true;
    const done = (segments: EncodingSegment[] | null) => {
      if (active) setResult({ target, arch, bytes, segments });
    };
    void invoke<EncodingSegment[] | null>('inspect_x86_encoding', { arch, bytes: displayedBytes(bytes) })
      .then(done, () => done(null));
    return () => { active = false; };
  }, [target, arch, bytes]);
  return result?.target === target && result.arch === arch && result.bytes === bytes ? result.segments : undefined;
}

function Follow({ target, row, reference }: { target: InstructionHelpTarget; row: HelpRow; reference?: Reference }) {
  const segments = useSegments(target, row.arch, row.is_invalid ? undefined : row.bytes);
  const bytes = displayedBytes(row.bytes);
  const arm = reference && row.arch === 'Arm64' ? armEncoding(bytes, reference) : null;
  const summaries = arm && arm.candidates.length ? arm.summaries : reference && instructionSummaries(reference, bytes, segments);
  return <>
    <div>
      <p className="text-muted-foreground">{architectureNames[row.arch]} · <code data-testid="help-address">{row.address}</code></p>
      <p className="font-mono text-sm font-semibold">{row.mnemonic} {row.op_str}</p>
    </div>
    {row.is_invalid ? <p>Undecodable instruction</p> : <div data-testid="help-summary">
      {reference?.prefix && <p>{reference.prefix}</p>}
      {summaries?.map(summary => <p key={summary}>{summary}</p>)}
      {summaries?.length === 0 && (segments !== undefined || !reference?.meanings.length) && <p>Summary unavailable</p>}
    </div>}
    <h3 className={heading}>This instruction</h3>
    {segments ? <X86Layout bytes={bytes} segments={segments} /> : <>
      <p className="font-mono">{row.bytes}</p>
      {!row.is_invalid && row.arch === 'Arm64' && reference && <ArmLayout layout={arm} />}
      {segments === null && <p>Layout unavailable</p>}
    </>}
    {!!reference?.meanings.length && <details>
      <summary className="cursor-pointer font-semibold">Reference forms</summary>
      <Forms reference={reference} arch={row.arch} />
    </details>}
  </>;
}

const notices = <details className="text-xs text-muted-foreground border-t pt-2">
  <summary className="cursor-pointer">Sources and licenses</summary>
  <div className="whitespace-pre-wrap">{intelNotice}{armNotice}{decoderNotice}</div>
</details>;

interface Props { target: InstructionHelpTarget; defaultArch?: Architecture | null }

export const DisassemblyHelpView = memo(function DisassemblyHelpView({ target, defaultArch }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [manual, setManual] = useState<{ query: string; arch: Architecture; reveal: number }>();
  // Manual only observes explicit reveals. A hidden pane reads the latest row on show.
  const snapshot = useSyncExternalStore(target.subscribe, () => {
    const current = target.getSnapshot();
    return !visible || manual?.reveal === current.reveal ? null : current;
  });
  const following = !manual || snapshot !== null;
  const row = snapshot?.row;
  const reveal = target.getSnapshot().reveal;
  const arch = following ? row?.arch ?? defaultArch ?? 'X64' : manual.arch;
  const query = following ? row?.is_invalid ? '' : row?.mnemonic ?? '' : manual.query.trim();
  const reference = useReference(arch, visible ? query : '');
  useLayoutEffect(() => {
    const el = panel.current!;
    // rc-dock's maximized panel covers siblings without changing their sizes.
    const max = el.closest('.dock-layout')?.querySelector(':scope > .dock-mbox');
    const update = () => setVisible(!!(el.clientWidth && el.clientHeight) &&
      (!max?.classList.contains('dock-mbox-show') || max.contains(el)));
    const observer = new ResizeObserver(update);
    observer.observe(el);
    const maximize = new MutationObserver(update);
    if (max) maximize.observe(max, { attributes: true, attributeFilter: ['class'] });
    return () => { observer.disconnect(); maximize.disconnect(); };
  }, []);
  const address = following ? row?.address : undefined;
  useLayoutEffect(() => { if (viewport.current) viewport.current.scrollTop = 0; }, [target, address, query, arch, following]);

  return <DockPanel ref={panel} data-testid="disassembly-help">
    <PanelToolbar stack>
      <div className="flex flex-wrap gap-1 items-center">
        <Input aria-label="Mnemonic" placeholder="Mnemonic" inputSize="xs" className="min-w-24 flex-1 font-mono"
          value={following ? '' : manual.query} onChange={e => setManual({ query: e.target.value, arch, reveal })} />
        <Select value={arch} onValueChange={value => setManual({ query: following ? query : manual.query, arch: value as Architecture, reveal })}>
          <SelectTrigger size="xs" aria-label="Architecture" data-testid="help-arch"><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(architectureNames).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
        </Select>
        <Button size="xs" variant={following ? 'secondary' : 'outline'} aria-pressed={following} onClick={() => setManual(undefined)}>
          <MousePointer2 />Follow disassembly
        </Button>
      </div>
    </PanelToolbar>
    <PanelBody viewportRef={viewport}>
      {visible && <div className="space-y-3 p-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
        {reference === null && <p>Reference catalog unavailable</p>}
        {following && row ? <Follow target={target} row={row} reference={reference ?? undefined} /> : !query ? (
          <EmptyState icon={<BookOpen className={STATE_ICON_CLASS} />} title={following ? 'Click an instruction or type a mnemonic' : 'Type a mnemonic'} />
        ) : reference && (reference.meanings.length ? <>
          <h3 className={heading}>Reference forms · {reference.spelling}</h3>
          {reference.prefix && <p>{reference.prefix}</p>}
          <Forms reference={reference} arch={arch} />
        </> : <EmptyState icon={<BookOpen className={STATE_ICON_CLASS} />} title={`No reference for ${reference.spelling} on ${architectureNames[arch]}`} />)}
        {notices}
      </div>}
    </PanelBody>
  </DockPanel>;
});
