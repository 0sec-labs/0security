const REPOSITORY_GIT_OVERRIDES = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
]);

export function workspaceGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Git commands must act on the selected checkout or its disposable worktree.
  const scoped = Object.fromEntries(Object.entries(env).filter(([name]) => {
    const key = name.toUpperCase();
    return key !== "GIT_NO_REPLACE_OBJECTS" && !REPOSITORY_GIT_OVERRIDES.has(key);
  }));
  return { ...scoped, GIT_NO_REPLACE_OBJECTS: "1" };
}
