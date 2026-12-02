// SPDX-License-Identifier: AGPL-3.0-only
// Records whether other threads worked while a check ran: the native threads of this process before and
// after (never of other processes), and the CPU time of all threads except the calling one.
#pragma once
#include <cstdio>
#include <ctime>

#ifdef __APPLE__
#    include <mach/mach.h>
#endif

class ThreadEvidence {
public:
    ThreadEvidence() : threads_(count()), process_(seconds(CLOCK_PROCESS_CPUTIME_ID)), own_(seconds(CLOCK_THREAD_CPUTIME_ID)) {}

    void print() const {
        const double other = (seconds(CLOCK_PROCESS_CPUTIME_ID) - process_) - (seconds(CLOCK_THREAD_CPUTIME_ID) - own_);
        std::printf("EVIDENCE os_threads_before=%d os_threads_after=%d other_cpu_s=%.4f\n", threads_, count(), other);
    }

private:
    static int count() {
#ifdef __APPLE__
        thread_act_array_t list;
        mach_msg_type_number_t size = 0;
        if (task_threads(mach_task_self(), &list, &size) != KERN_SUCCESS) return -1;
        for (mach_msg_type_number_t i = 0; i < size; ++i) mach_port_deallocate(mach_task_self(), list[i]);
        vm_deallocate(mach_task_self(), reinterpret_cast<vm_address_t>(list), size * sizeof(thread_act_t));
        return static_cast<int>(size);
#else
        return -1;
#endif
    }
    static double seconds(clockid_t clock) {
        timespec t{};
        clock_gettime(clock, &t);
        return static_cast<double>(t.tv_sec) + static_cast<double>(t.tv_nsec) * 1e-9;
    }

    int threads_;
    double process_, own_;
};
