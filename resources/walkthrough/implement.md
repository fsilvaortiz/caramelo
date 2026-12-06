# Implement and verify

Once the tasks are approved, click **▶ Implement**:

- Tasks run one by one; tasks marked `[P]` run in parallel.
- Before each task, Caramelo saves a **git safety stash**, so every change can be undone.
- Each kind of question (file writes, shell commands, optional hooks) is asked once and has an **always** answer.
- You get **one summary** at the end.

Then click **⟲ Converge**. Caramelo checks the code against the spec, plan and constitution, and appends any remaining work as new tasks.
