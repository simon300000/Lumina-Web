// SPDX-License-Identifier: AGPL-3.0-only
// The smallest module for pthread.spec.ts: every thread, including the caller, adds its number.
#include <emscripten/emscripten.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>

static atomic_int total;

static void* add(void* number) {
  atomic_fetch_add(&total, (int)(intptr_t)number);
  return NULL;
}

/** Returns 1 + 2 + ... + threads, or -1 if a thread cannot start. */
EMSCRIPTEN_KEEPALIVE int probe(int threads) {
  pthread_t ids[16];
  if (threads < 1 || threads > 16) return -1;
  atomic_store(&total, threads);
  for (int i = 1; i < threads; i++) {
    if (pthread_create(&ids[i], NULL, add, (void*)(intptr_t)i) != 0) return -1;
  }
  for (int i = 1; i < threads; i++) pthread_join(ids[i], NULL);
  return atomic_load(&total);
}
