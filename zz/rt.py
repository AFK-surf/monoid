import sys
p=sys.argv[1]; s=open(p).read()
a='static PION_NOINLINE PION_MINSIZE void pion_finish_panic(const char *msg, const char *file, int32_t line, int print) {\n'
assert a in s
s=s.replace(a,r'''
extern IMAGE_DOS_HEADER __ImageBase;
static PION_NOINLINE void zz_stack(void) {
    uintptr_t b = (uintptr_t)&__ImageBase; IMAGE_NT_HEADERS *nt = (IMAGE_NT_HEADERS *)(b + (uintptr_t)__ImageBase.e_lfanew);
    uintptr_t lo = b + nt->OptionalHeader.BaseOfCode, hi = lo + nt->OptionalHeader.SizeOfCode;
    volatile uintptr_t here = 0; uintptr_t *p = (uintptr_t *)&here, *end = (uintptr_t *)((NT_TIB *)NtCurrentTeb())->StackBase;
    for (int n = 0; p < end && n < 500; p++) if (*p >= lo && *p < hi) { fprintf(stderr, "zzstack %llx\n", (unsigned long long)(*p - b)); n++; }
    fflush(stderr);
}
'''+a+'    zz_stack();\n')
b='    if (__builtin_expect(len < 0, 0)) {\n        PION_FAIL(bytes_length);'
assert s.count(b)==1
s=s.replace(b,b.replace('PION_FAIL','fprintf(stderr, "zzlen %lld\\n", (long long)len); PION_FAIL'))
open(p,'w').write(s)
