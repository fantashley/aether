// For a test build only (#322): see src-tauri/measure/src/lib.rs.
#pragma once
/// Read the next made-up message in `dir`. JSON, to be given back to `aether_measure_free`.
char *aether_measure_read(const char *dir, const char *https);
void aether_measure_free(char *text);
