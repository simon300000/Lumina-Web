/* SPDX-License-Identifier: AGPL-3.0-only AND PSF-2.0
 *
 * expat as it is used by xml.etree.ElementTree. The handlers and the unknown-encoding
 * handler are ported from CPython 3.12.16, Modules/_elementtree.c and Modules/pyexpat.c
 * (https://github.com/python/cpython). Changes: handlers write a stream of small
 * operations for JavaScript instead of creating Python objects, and Python's codecs are
 * looked up in a generated table. See LICENSE.cpython.
 *
 * _elementtree.c: Licensed to PSF under a Contributor Agreement.
 * Copyright (c) 1999-2009 by Secret Labs AB.  All rights reserved.
 * Copyright (c) 1999-2009 by Fredrik Lundh.
 */

#include <emscripten/emscripten.h>
#include <malloc.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "expat.h"

#define API EMSCRIPTEN_KEEPALIVE

/* The caller handles every exception, so none can leave the stack pointer wrong. */

/* Reads the operations. Returns 0 to stop the parser. */
EM_JS(int, lx_js_flush, (int count, int bytes, int units), { return Module.lxFlush(count, bytes, units); });
/* Reports a Python exception raised by a handler. */
EM_JS(void, lx_js_failure, (int kind, uint32_t data, int size, double line, double column),
      { Module.lxFailure(kind, data, size, line, column); });

/* ---------------------------------------------------------------------- */
/* Output. Each operation is `kind | value << 3`. Text is UTF-8. Lengths are in UTF-16
 * units, so that JavaScript can decode all the text at once and cut it into strings. */

enum {
    OP_PART,   /* value units, the start of the next string */
    OP_STRING, /* value units, an argument for a later operation */
    OP_START,  /* value arguments: tag, then names and values of the attributes */
    OP_END,
    OP_DATA,   /* value units of character data */
    OP_FLUSH,  /* a comment: the tree builder assigns the collected character data */
    OP_START_NS, /* arguments: prefix, URI */
};

#define MAX_OPS 32768
#define TEXT_SIZE (1 << 18)

static uint32_t ops[MAX_OPS];
static char text[TEXT_SIZE];
static int op_count, text_bytes, text_units;
static XML_Parser current;
static int failed;        /* a Python exception is set */
static int stopped;       /* JavaScript failed */
static int out_of_memory; /* malloc failed. expat's own limits do not set this. */

static void flush(void) {
    if (op_count > 0 && !stopped && !lx_js_flush(op_count, text_bytes, text_units)) {
        stopped = 1;
        XML_StopParser(current, XML_FALSE);
    }
    op_count = text_bytes = text_units = 0;
}

static void emit(uint32_t kind, uint32_t value) {
    if (op_count == MAX_OPS) flush();
    ops[op_count++] = kind | value << 3;
}

static int copy_text(const char *from, int size) {
    int units = 0;
    for (int i = 0; i < size; i++) {
        const unsigned char c = (unsigned char)from[i];
        units += ((c & 0xC0) != 0x80) + (c >= 0xF0);
    }
    memcpy(text + text_bytes, from, (size_t)size);
    text_bytes += size;
    text_units += units;
    return units;
}

/* Adds text with one operation, or with several when the buffer is full. */
static void emit_text(uint32_t part, uint32_t last, const char *from, int size) {
    if (op_count == MAX_OPS) flush();
    while (size > TEXT_SIZE - text_bytes) {
        int room = TEXT_SIZE - text_bytes;
        while (room > 0 && ((unsigned char)from[room] & 0xC0) == 0x80) room--;
        if (room > 0) {
            const int units = copy_text(from, room);
            ops[op_count++] = part | (uint32_t)units << 3;
            from += room;
            size -= room;
        }
        flush();
    }
    const int units = copy_text(from, size);
    ops[op_count++] = last | (uint32_t)units << 3;
}

static void emit_string(const char *string) {
    emit_text(OP_PART, OP_STRING, string, (int)strlen(string));
}

/* makeuniversal */
static void emit_name(const char *name) {
    const size_t size = strlen(name);
    if (memchr(name, '}', size) != NULL) emit_text(OP_PART, OP_PART, "{", 1);
    emit_text(OP_PART, OP_STRING, name, (int)size);
}

static void fail(int kind, const char *data, int size, double line, double column) {
    failed = 1;
    lx_js_failure(kind, (uint32_t)(uintptr_t)data, size, line, column);
}

/* ---------------------------------------------------------------------- */
/* The unknown-encoding handler (pyexpat.c), with the codec lookup of PyUnicode_Decode. */

/* Values below zero in lx_codec.table, also used as error kinds. */
#define LX_UNKNOWN (-1)
#define LX_NOT_TEXT (-2)
#define LX_MULTIBYTE (-3)
#define LX_UNDEFINED (-4)
#define LX_IDNA (-5)
#define LX_PUNYCODE (-6)
#define LX_UNDEFINED_ENTITY 1

struct lx_codec {
    const char *name;
    short table;
    short is_alias;
};

#include "python_codecs.h"

static const struct lx_codec *find_codec(const char *name) {
    int low = 0, high = (int)(sizeof(lx_codecs) / sizeof(lx_codecs[0]));
    while (low < high) {
        const int middle = (low + high) / 2;
        const int order = strcmp(name, lx_codecs[middle].name);
        if (order == 0) return &lx_codecs[middle];
        if (order < 0) high = middle;
        else low = middle + 1;
    }
    return NULL;
}

/* Returns a table number or an error kind. */
static int lookup_codec(const char *encoding) {
    char name[64]; /* longer than all names */
    size_t length = 0;
    int punct = 0, dots = 0;
    /* _Py_normalize_encoding */
    for (const char *e = encoding; *e != 0; e++) {
        const char c = *e;
        const int upper = c >= 'A' && c <= 'Z';
        if (upper || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.') {
            if (length + 2 >= sizeof(name)) return LX_UNKNOWN;
            if (punct && length > 0) name[length++] = '_';
            punct = 0;
            dots += c == '.';
            name[length++] = upper ? (char)(c + ('a' - 'A')) : c;
        } else {
            punct = 1;
        }
    }
    name[length] = 0;
    /* encodings.search_function: a few aliases have dots. Otherwise, the name with underscores
     * instead of dots can be an alias, but not a module. */
    const struct lx_codec *codec = find_codec(name);
    if (codec == NULL && dots) {
        for (size_t i = 0; i < length; i++) {
            if (name[i] == '.') name[i] = '_';
        }
        codec = find_codec(name);
        if (codec != NULL && !codec->is_alias) codec = NULL;
    }
    if (codec == NULL) return LX_UNKNOWN;
    return codec->table;
}

static int unknown_encoding_handler(void *data, const XML_Char *name, XML_Encoding *info) {
    (void)data;
    if (failed) return XML_STATUS_ERROR;
    const int table = lookup_codec(name);
    if (table < 0) {
        fail(table, name, (int)strlen(name), 0, 0);
        return XML_STATUS_ERROR;
    }
    for (int i = 0; i < 256; i++) {
        const int ch = lx_tables[table][i];
        info->map[i] = ch != 0xFFFD ? ch : -1;
    }
    info->data = NULL;
    info->convert = NULL;
    info->release = NULL;
    return XML_STATUS_OK;
}

/* ---------------------------------------------------------------------- */
/* Handlers (_elementtree.c). After the first exception, they ignore all other events. */

static void default_handler(void *data, const XML_Char *data_in, int data_len) {
    (void)data;
    if (data_len < 2 || data_in[0] != '&') return;
    if (failed) return;
    /* XMLParser.entity is always empty. */
    fail(LX_UNDEFINED_ENTITY, data_in, data_len, (double)XML_GetCurrentLineNumber(current),
         (double)XML_GetCurrentColumnNumber(current));
}

static void start_handler(void *data, const XML_Char *tag, const XML_Char **attributes) {
    (void)data;
    if (failed) return;
    uint32_t count = 1;
    emit_name(tag);
    while (attributes[0] && attributes[1]) {
        emit_name(attributes[0]);
        emit_string(attributes[1]);
        attributes += 2;
        count += 2;
    }
    emit(OP_START, count);
}

static void end_handler(void *data, const XML_Char *tag) {
    (void)data;
    (void)tag;
    if (!failed) emit(OP_END, 0);
}

static void data_handler(void *data, const XML_Char *data_in, int data_len) {
    (void)data;
    if (failed) return;
    if (op_count > 0 && (ops[op_count - 1] & 7) == OP_DATA && data_len <= TEXT_SIZE - text_bytes) {
        ops[op_count - 1] += (uint32_t)copy_text(data_in, data_len) << 3;
    } else {
        emit_text(OP_DATA, OP_DATA, data_in, data_len);
    }
}

static void start_ns_handler(void *data, const XML_Char *prefix, const XML_Char *uri) {
    (void)data;
    if (failed) return;
    emit_string(prefix ? prefix : "");
    emit_string(uri ? uri : "");
    emit(OP_START_NS, 0);
}

static void end_ns_handler(void *data, const XML_Char *prefix) {
    (void)data;
    (void)prefix;
}

static void comment_handler(void *data, const XML_Char *comment) {
    (void)data;
    (void)comment;
    if (!failed) emit(OP_FLUSH, 0);
}

/* These two do nothing for the standard TreeBuilder, but expat does not pass the events
 * on to the default handler when a handler is set. */
static void pi_handler(void *data, const XML_Char *target, const XML_Char *content) {
    (void)data;
    (void)target;
    (void)content;
}

static void start_doctype_handler(void *data, const XML_Char *name, const XML_Char *sysid,
                                  const XML_Char *pubid, int has_internal_subset) {
    (void)data;
    (void)name;
    (void)sysid;
    (void)pubid;
    (void)has_internal_subset;
}

/* ---------------------------------------------------------------------- */
/* Memory. expat counts its memory by itself; this only notices real failures. */

static void *lx_malloc(size_t size) {
    void *block = malloc(size);
    if (block == NULL) out_of_memory = 1;
    return block;
}

static void *lx_realloc(void *old, size_t size) {
    void *block = realloc(old, size);
    if (block == NULL) out_of_memory = 1;
    return block;
}

static const XML_Memory_Handling_Suite memory_suite = {lx_malloc, lx_realloc, free};

/* ---------------------------------------------------------------------- */
/* Interface. Pointers are passed as 32-bit numbers. */

#define PARSER(p) ((XML_Parser)(uintptr_t)(p))

API uint32_t lx_ops(void) { return (uint32_t)(uintptr_t)ops; }
API uint32_t lx_text(void) { return (uint32_t)(uintptr_t)text; }

/* Bytes in use on the heap. */
API double lx_allocated_bytes(void) { return (double)mallinfo().uordblks; }

/* XMLParser.__init__. `salt` has 16 bytes. Returns 0 when memory runs out. */
API uint32_t lx_create(uint32_t salt, int report_namespaces) {
    XML_Parser parser = XML_ParserCreate_MM(NULL, &memory_suite, "}");
    if (parser == NULL) return 0;
    XML_SetHashSalt16Bytes(parser, (const uint8_t *)(uintptr_t)salt);
    if (report_namespaces) { /* only when iterparse asks for start-ns */
        XML_SetNamespaceDeclHandler(parser, start_ns_handler, end_ns_handler);
    }
    XML_SetElementHandler(parser, start_handler, end_handler);
    XML_SetDefaultHandlerExpand(parser, default_handler);
    XML_SetCharacterDataHandler(parser, data_handler);
    XML_SetCommentHandler(parser, comment_handler);
    XML_SetProcessingInstructionHandler(parser, pi_handler);
    XML_SetStartDoctypeDeclHandler(parser, start_doctype_handler);
    XML_SetUnknownEncodingHandler(parser, unknown_encoding_handler, NULL);
    return (uint32_t)(uintptr_t)parser;
}

API void lx_free(uint32_t parser) { XML_ParserFree(PARSER(parser)); }

/* lx_buffer and lx_parse do the two halves of XML_Parse: the input is written directly
 * into expat's buffer. Returns 0 on failure. */
API uint32_t lx_buffer(uint32_t parser, int size) {
    out_of_memory = 0;
    return (uint32_t)(uintptr_t)XML_GetBuffer(PARSER(parser), size);
}

/* Returns 0 if expat reports an error. */
API int lx_parse(uint32_t parser, int size, int is_final) {
    current = PARSER(parser);
    failed = stopped = out_of_memory = 0;
    op_count = text_bytes = text_units = 0;
    const enum XML_Status status = XML_ParseBuffer(current, size, is_final);
    flush();
    return status == XML_STATUS_OK;
}

API int lx_out_of_memory(void) { return out_of_memory; }
API int lx_error_code(uint32_t parser) { return (int)XML_GetErrorCode(PARSER(parser)); }
API uint32_t lx_error_string(int code) { return (uint32_t)(uintptr_t)XML_ErrorString((enum XML_Error)code); }
API double lx_error_line(uint32_t parser) { return (double)XML_GetErrorLineNumber(PARSER(parser)); }
API double lx_error_column(uint32_t parser) { return (double)XML_GetErrorColumnNumber(PARSER(parser)); }
