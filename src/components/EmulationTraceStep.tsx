import { Fragment, type ReactNode } from "react";
import { stepLabel, type TraceStep } from "@/lib/emulationTrace";
import { LINK_VALUE_CLASS } from "@/lib/utils";
import { ScrollArea } from "./ui/scroll-area";
import { Button } from "./ui/button";

export interface TraceNavigation {
  onNavigateToAddress?: (va: string) => void;
  onNavigateToMemory?: (va: string) => void;
  canNavigateToTraceAddress?: (va: string) => boolean;
}

export interface InteractiveTrace extends TraceNavigation {
  dismiss: () => void;
}

interface StepProps {
  step: TraceStep;
  navigation: InteractiveTrace;
}

/** Only known destinations become controls. In an image, even a valid VA
 *  can belong to the emulator's private stack or an import stub. */
export function TraceLink({ navigation, va, memory, children }: {
  navigation: InteractiveTrace;
  va?: string | null;
  memory?: boolean;
  children: string;
}) {
  const navigate = memory ? navigation.onNavigateToMemory : navigation.onNavigateToAddress;
  if (!navigate || !va || !/^0x[0-9a-f]{1,16}$/i.test(va) || navigation.canNavigateToTraceAddress?.(va) === false) {
    return <>{children}</>;
  }
  const address = `0x${va.slice(2)}`;
  return (
    <Button
      variant="link"
      className={`inline h-auto p-0 font-mono text-[length:inherit] leading-[inherit] whitespace-[inherit] ${LINK_VALUE_CLASS}`}
      title={`${memory ? "Open memory at" : "Jump to"} ${address}`}
      onClick={() => { navigation.dismiss(); navigate(address); }}
    >
      {children}
    </Button>
  );
}

export function TraceAssembly({ step, navigation }: StepProps) {
  const { mnemonic, opStr, jumpTarget, memRef } = step;
  let operand: ReactNode = opStr;
  if (opStr && jumpTarget) {
    operand = <TraceLink navigation={navigation} va={jumpTarget}>{opStr}</TraceLink>;
  } else if (memRef) {
    // Brackets delimit the link text only; the decoder supplies the slot VA.
    const match = opStr.match(/\[[^\]]*\]/);
    if (match?.index !== undefined) {
      operand = (
        <>
          {opStr.slice(0, match.index)}
          <TraceLink navigation={navigation} va={memRef} memory>{match[0]}</TraceLink>
          {opStr.slice(match.index + match[0].length)}
        </>
      );
    }
  }
  return <>{mnemonic}{opStr && <> {operand}</>}</>;
}

function TraceMemory({ step, navigation, separator }: StepProps & { separator: string }) {
  const accesses = (kind: "R" | "W", entries: TraceStep["memoryReads"]) => entries.map(({ address, data }, i) => (
    <Fragment key={i}>
      {i > 0 && separator}{kind} <TraceLink navigation={navigation} va={address} memory>{address}</TraceLink> [{data}]
    </Fragment>
  ));
  return (
    <>
      {accesses("R", step.memoryReads)}
      {step.memoryReads.length > 0 && step.memoryWrites.length > 0 && separator}
      {accesses("W", step.memoryWrites)}
    </>
  );
}

function hasMemory(step: TraceStep) {
  return step.memoryReads.length > 0 || step.memoryWrites.length > 0;
}

export function TraceValues({ step, navigation, separator = ", " }: StepProps & { separator?: string }) {
  return (
    <>
      {step.changes && <span className="text-syn-accent">{step.changes}</span>}
      {step.changes && hasMemory(step) && separator}
      {hasMemory(step) && <TraceMemory step={step} navigation={navigation} separator=", " />}
    </>
  );
}

/** Both popups expose the same destinations, including past passes over a PC. */
export function TraceStepDetails({ step, navigation, children }: StepProps & { children?: ReactNode }) {
  return (
    <ScrollArea className="max-h-[280px]">
      <div className="mb-1 pb-1 border-b border-border/50">
        <div className="text-muted-foreground">
          {!step.registers && `Block #${step.index}: `}
          <TraceLink navigation={navigation} va={step.address}>{stepLabel(step)}</TraceLink>
          {step.symbol && <> {step.address.toLowerCase()}</>}
        </div>
        <div className="whitespace-pre-wrap"><TraceAssembly step={step} navigation={navigation} /></div>
        {step.changes && <div className="text-syn-accent whitespace-pre-wrap">{step.changes}</div>}
      </div>
      {children}
      {hasMemory(step) && (
        <div className="mb-1">
          <div className="text-muted-foreground mb-0.5">Memory at step #{step.index}:</div>
          <pre className="whitespace-pre-wrap"><TraceMemory step={step} navigation={navigation} separator={"\n"} /></pre>
        </div>
      )}
      {step.registers && (
        <>
          <div className="text-muted-foreground mb-1">Registers at step #{step.index}:</div>
          <pre className="whitespace-pre-wrap">{step.registers}</pre>
        </>
      )}
    </ScrollArea>
  );
}
