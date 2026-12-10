/**
 * Tests that fake the filesystem key their files by POSIX-style paths such as "/work/redteam.yaml". The product
 * resolves every path first, so on Windows it asks for "D:\work\redteam.yaml". `vkey` maps either spelling to the
 * POSIX one (drive letter dropped, backslashes turned into slashes); on Linux and macOS it returns the path unchanged.
 */
export const vkey = (path: string): string => path.replace(/\\/g, "/").replace(/^[A-Za-z]:(?=\/)/, "");

/** Like `vkey`, for text that contains paths (messages, warnings): drops every drive letter and flips every backslash. */
export const vtext = (text: string): string => text.replace(/\\/g, "/").replace(/\b[A-Za-z]:(?=\/)/g, "");
