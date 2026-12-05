import GLib from 'gi://GLib';

// Set by build.mjs from the helper's Cargo package version.
declare const TRANSCRIBER_HELPER_VERSION: string;
export const helperVersion = TRANSCRIBER_HELPER_VERSION;
export const helperInstallCommand = `curl -fsSL https://github.com/amir-reza-bijandi/gnome-transcriber/releases/download/helper-v${helperVersion}/install-helper.sh | bash`;

export function getHelperPath(): string {
  const name = `transcriber-helper-v${helperVersion}`;
  const bin = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin']);
  const expected = GLib.build_filenamev([bin, name]);
  if (GLib.file_test(expected, GLib.FileTest.IS_EXECUTABLE)) return expected;
  const onPath = GLib.find_program_in_path(name);
  if (onPath) return onPath;

  // The published 0.1.0 installer predates versioned executable names.
  if (helperVersion === '0.1.0') {
    const legacy = GLib.build_filenamev([bin, 'transcriber-helper']);
    if (GLib.file_test(legacy, GLib.FileTest.IS_EXECUTABLE)) return legacy;
    return GLib.find_program_in_path('transcriber-helper') ?? expected;
  }
  return expected;
}
