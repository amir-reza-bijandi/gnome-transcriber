# Micscribe

On-device speech-to-text for Linux: a standalone command-line program, and a GNOME Shell extension that dictates through it.

## Language

**Micscribe**:
The standalone command-line program that records and transcribes speech. It serves terminal users and **Clients** equally.
_Avoid_: MicScribe, helper, backend

**Micscribe extension**:
The GNOME Shell extension for dictation. It is one **Client** of **Micscribe**.
_Avoid_: Transcriber, Micscribe (on its own)

**Client**:
A program that drives **Micscribe** through its machine-readable protocol.
_Avoid_: App, consumer, frontend

**Language pack**:
A downloadable speech model that transcribes one or more languages.
_Avoid_: Model, language model

**Helper**:
The private program inside today's extension that **Micscribe** replaces. Use it only when describing the existing code.
