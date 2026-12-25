// The plugin's worker. Orca starts it on the panel's first request; it rebuilds the
// board from the local Orca CLI and keeps only board dismissals in orca.storage.
// Closed-session requests read local Orca/Codex stores and can reveal an existing tab.
import type { OrcaWorkerApi } from 'orca/worker'
import { createBoardService, type BoardService, type BoardServiceOptions } from './service.ts'

let service: BoardService | null = null

export type WorkerOverrides = Omit<BoardServiceOptions, 'orca'>

export function activateWith(orca: OrcaWorkerApi, overrides: WorkerOverrides = {}): BoardService {
  const active = createBoardService({ ...overrides, orca })
  service = active
  orca.panels.handle('board.get', async () => active.get())
  orca.panels.handle('board.view', async (input) => active.view(input))
  orca.panels.handle('board.openItem', async (input) => active.openItem(input))
  orca.panels.handle('board.dismiss', async (input) => active.dismiss(input))
  orca.panels.handle('board.closed.list', async () => active.listClosed())
  orca.panels.handle('board.closed.open', async (input) => active.openClosed(input))
  return active
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWith(orca)
}

export function deactivate(): void {
  service?.dispose()
  service = null
}
