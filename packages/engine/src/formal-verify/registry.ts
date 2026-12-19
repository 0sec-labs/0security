/**
 * Extensible solver backend registry with runtime detection.
 */
import type { FormalBackendId } from "../shared/formal-verify.js";
import { probeAllSolvers, type pickBackend as PickBackendType } from "./capability.js";
import { pickBackend, probeSolver } from "./capability.js";
import type { SolverBackend, SolverProbe } from "./port.js";
import { ApalacheBackend, QuintBackend, TlcBackend } from "./state-machine-runner.js";
import { Z3Backend } from "./z3-runner.js";

export type { PickBackendType };

const defaultFactories: Record<FormalBackendId, () => SolverBackend> = {
  z3: () => new Z3Backend(),
  quint: () => new QuintBackend(),
  tlc: () => new TlcBackend(),
  apalache: () => new ApalacheBackend(),
};

export class SolverRegistry {
  private readonly backends = new Map<FormalBackendId, SolverBackend>();

  constructor(backends?: Partial<Record<FormalBackendId, SolverBackend>>) {
    for (const id of Object.keys(defaultFactories) as FormalBackendId[]) {
      this.backends.set(id, backends?.[id] ?? defaultFactories[id]());
    }
  }

  get(id: FormalBackendId): SolverBackend {
    return this.backends.get(id)!;
  }

  register(backend: SolverBackend): void {
    this.backends.set(backend.id, backend);
  }

  async probeAll(): Promise<SolverProbe[]> {
    const probes: SolverProbe[] = [];
    for (const backend of this.backends.values()) {
      probes.push(await backend.probe());
    }
    return probes;
  }
}

export { pickBackend, probeAllSolvers, probeSolver };
