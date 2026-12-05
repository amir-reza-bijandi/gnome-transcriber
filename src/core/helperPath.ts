import GLib from 'gi://GLib';

export function getHelperPath(): string {
  return (
    GLib.find_program_in_path('transcriber-helper') ??
    GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'transcriber-helper'])
  );
}
