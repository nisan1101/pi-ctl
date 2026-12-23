# pi-ctl

Pi executes work. pi-ctl lets callers detach, inspect and resume it.

## Language

**Job**: A persistent handle to a **Session** with one reported state for its latest execution.

**Session**: The Pi conversation that persists across **Turns** of a **Job**.

**Turn**: One execution initiated by `start` or `send`. It can span multiple model steps; `steer` and `follow-up` remain part of the same **Turn**.

**Orchestrator**: The detached process that coordinates one **Turn**, manages its **Worker** and exits after cleanup.
_Avoid_: Runner

**Worker**: The Pi process that executes a **Turn**.

**Client**: A CLI invocation that interacts with a **Job**. A **Client** can exit without stopping the **Turn**.
