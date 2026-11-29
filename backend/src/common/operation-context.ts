import { AsyncLocalStorage } from "node:async_hooks";

type Operation = { operationId: string; meetingId?: string; live?: boolean };

const operations = new AsyncLocalStorage<Operation>();

export function runWithOperation<T>(operation: Operation, fn: () => T): T {
  return operations.run(operation, fn);
}

export function operationLogFields(): { operation_id?: string; meeting_id?: string } {
  const operation = operations.getStore();
  if (!operation) return {};
  return {
    operation_id: operation.operationId,
    ...(operation.meetingId === undefined ? {} : { meeting_id: operation.meetingId }),
  };
}

export function currentOperationId(): string | undefined {
  return operations.getStore()?.operationId;
}

export function isLiveOperation(): boolean {
  return operations.getStore()?.live === true;
}
