// The C ABI of native/iroh-direct/src/ffi.rs. Returned strings are UTF-8 JSON owned by the
// library; release each with t3_iroh_string_free.
#pragma once

#include <stdint.h>

char *t3_iroh_start(const char *config);
void t3_iroh_warm(uint64_t id);
char *t3_iroh_state(uint64_t id);
void t3_iroh_stop(uint64_t id);
void t3_iroh_string_free(char *value);
