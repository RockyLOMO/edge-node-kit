param(
  [ValidateSet('GroupController', 'Child')]
  [string]$Mode = 'Child'
)

# Windows Job Object helper with two modes:
# - GroupController: the single owner/writer of a lease's named parent group (created once, HardCap <= 70%).
# - Child: attaches a suspended process to the existing parent group (OpenJobObject only) and its own private
#   child job BEFORE ResumeThread. Never creates or resizes the parent group; never TerminateJobObject(group).
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

public sealed class XiaowangGroupSample {
  public double MachineBusyPercent { get; set; }
  public double GroupCpuPercent { get; set; }
  public double OtherCpuPercent { get; set; }
  public double CpuRatePercent { get; set; }
  public uint ActiveProcesses { get; set; }
  public bool ValidDelta { get; set; }
}

public sealed class XiaowangJobMetrics {
  public bool PreLaunchFailed { get; set; }
  public bool Started { get; set; }
  public int ExitCode { get; set; }
  public string ErrorMessage { get; set; }
  public double CpuUserMs { get; set; }
  public double CpuKernelMs { get; set; }
  public double CoreSeconds { get; set; }
  public ulong PeakCommittedBytes { get; set; }
  public uint TotalProcesses { get; set; }
  public uint ActiveProcesses { get; set; }
  public double CpuRatePercent { get; set; }
  public int LogicalCpus { get; set; }
  public List<double> CpuSamples1s { get; set; }
  public List<double> CpuCoreSecondsIntervals { get; set; }
  public List<double> MachineBusySamples1s { get; set; }
}

public static class XiaowangJob {
  const uint KillOnJobClose = 0x2000, CreateSuspended = 0x4, StillRunning = 258, WaitObject0 = 0;
  const uint HardCap = 1 | 4; // JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | HARD_CAP
  const uint MaxRate = 7000;  // hundredths of a percent: 7000 = 70.00%
  static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

  [StructLayout(LayoutKind.Sequential)]
  struct Limits {
    public long PerProcessTime, PerJobTime;
    public uint Flags;
    public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public Limits Basic;
    public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long UserTime, KernelTime, ThisPeriodUserTime, ThisPeriodKernelTime;
    public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Startup {
    public int Size;
    public IntPtr Reserved, Desktop, Title;
    public uint X, Y, XSize, YSize, XCount, YCount, FillAttribute, Flags;
    public ushort ShowWindow, ReservedSize;
    public IntPtr ReservedBytes, Stdin, Stdout, Stderr;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }

  [StructLayout(LayoutKind.Sequential)]
  struct CpuLimit { public uint Flags, Rate; }

  [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits value, int size);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref CpuLimit value, int size);
  [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting value, int size, IntPtr returned);
  [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out ExtendedLimits value, int size, IntPtr returned);
  [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out CpuLimit value, int size, IntPtr returned);
  [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string application, StringBuilder command, IntPtr process, IntPtr thread, bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out ProcessInfo info);
  [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  [DllImport("kernel32", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32", SetLastError=true)] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int kind);

  static void Check(bool ok) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  static long EpochMs(DateTime utc) {
    return (long)(utc.ToUniversalTime() - Epoch).TotalMilliseconds;
  }

  public static long NowEpochMs() {
    return EpochMs(DateTime.UtcNow);
  }

  public static long CurrentProcessStartedAtMs() {
    using (Process p = Process.GetCurrentProcess()) {
      return EpochMs(p.StartTime.ToUniversalTime());
    }
  }

  public static string Sha256Hex16(string text) {
    using (SHA256 sha = SHA256.Create()) {
      byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(text ?? String.Empty));
      StringBuilder sb = new StringBuilder(32);
      for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
      return sb.ToString().Substring(0, 16);
    }
  }

  public static bool IsParentAlive(int pid, double expectedStartMs) {
    if (pid <= 0) return false;
    Process p = null;
    try {
      p = Process.GetProcessById(pid);
      if (p.HasExited) return false;
      if (expectedStartMs > 0) {
        try {
          double actual = EpochMs(p.StartTime.ToUniversalTime());
          if (Math.Abs(actual - expectedStartMs) > 5000.0) return false;
        } catch {
          if (p.HasExited) return false;
        }
      }
      return !p.HasExited;
    } catch (ArgumentException) {
      return false; // PID confirmed absent
    } catch {
      try { return p != null && !p.HasExited; } catch { return false; }
    } finally {
      if (p != null) p.Dispose();
    }
  }

  static void SetRate(IntPtr job, uint rate) {
    var value = new CpuLimit { Flags = HardCap, Rate = rate };
    Check(SetInformationJobObject(job, 15, ref value, Marshal.SizeOf(typeof(CpuLimit))));
  }

  static CpuLimit QueryCpuLimit(IntPtr job) {
    CpuLimit limit;
    Check(QueryInformationJobObject(job, 15, out limit, Marshal.SizeOf(typeof(CpuLimit)), IntPtr.Zero));
    return limit;
  }

  static void VerifyGroupHardCap(IntPtr group) {
    CpuLimit limit = QueryCpuLimit(group);
    if (limit.Flags != HardCap || limit.Rate > MaxRate || limit.Rate == 0) {
      throw new InvalidOperationException("Parent CPU group does not enforce the required HardCap rate <= 70%");
    }
  }

  static void SetKillOnClose(IntPtr job) {
    var limits = new ExtendedLimits();
    limits.Basic.Flags = KillOnJobClose;
    Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))));
  }

  struct CounterSnapshot {
    public long Idle, Total, GroupTicks;
    public uint ActiveProcesses, TotalProcesses;
    public uint Rate;
  }

  static CounterSnapshot ReadCounters(IntPtr group) {
    long idle, kernel, user;
    Check(GetSystemTimes(out idle, out kernel, out user));
    Accounting a;
    Check(QueryInformationJobObject(group, 1, out a, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
    CpuLimit limit = QueryCpuLimit(group);
    if (limit.Flags != HardCap || limit.Rate > MaxRate || limit.Rate == 0) {
      throw new InvalidOperationException("CPU group hard cap is not enforced (flags or rate check failed)");
    }
    return new CounterSnapshot {
      Idle = idle,
      Total = kernel + user,
      GroupTicks = a.KernelTime + a.UserTime,
      ActiveProcesses = a.ActiveProcesses,
      TotalProcesses = a.TotalProcesses,
      Rate = limit.Rate
    };
  }

  // Create the named parent group once. Refuses to attach to any pre-existing job of that name.
  public static IntPtr CreateGroup(string name, double hardCapPercent) {
    if (String.IsNullOrEmpty(name)) throw new ArgumentException("CPU group name is required");
    if (Double.IsNaN(hardCapPercent) || Double.IsInfinity(hardCapPercent) || !(hardCapPercent > 0.0 && hardCapPercent <= 70.0)) {
      throw new InvalidOperationException("Hard cap percent must be within (0, 70]");
    }
    const uint JobObjectQuery = 0x0004;
    IntPtr probe = OpenJobObject(JobObjectQuery, false, name);
    int probeError = Marshal.GetLastWin32Error();
    if (probe != IntPtr.Zero) {
      CloseHandle(probe);
      throw new InvalidOperationException("CPU group name already exists; refusing to share a group with unknown owner");
    }
    if (probeError != 2) { // ERROR_FILE_NOT_FOUND only means absent
      throw new Win32Exception(probeError, "OpenJobObject existence probe failed");
    }

    IntPtr group = CreateJobObject(IntPtr.Zero, name);
    if (group == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    if (Marshal.GetLastWin32Error() == 183) { // ERROR_ALREADY_EXISTS
      CloseHandle(group);
      throw new InvalidOperationException("CPU group was created concurrently by another process");
    }
    try {
      SetKillOnClose(group);
      SetRate(group, MaxRate);
      VerifyGroupHardCap(group);
      return group;
    } catch {
      CloseHandle(group);
      throw;
    }
  }

  public sealed class CounterSnapshotHolder {
    internal long Idle, Total, GroupTicks;
    internal bool Initialized;
  }

  public static CounterSnapshotHolder NewCounterHolder() {
    return new CounterSnapshotHolder();
  }

  public static XiaowangGroupSample ReadGroup(IntPtr group, CounterSnapshotHolder state, double hardCapPercent, bool step) {
    if (group == IntPtr.Zero) throw new InvalidOperationException("CPU group handle is closed");
    CounterSnapshot now = ReadCounters(group);
    var result = new XiaowangGroupSample {
      ActiveProcesses = now.ActiveProcesses,
      CpuRatePercent = now.Rate / 100.0,
      ValidDelta = false
    };
    if (!state.Initialized) {
      state.Idle = now.Idle;
      state.Total = now.Total;
      state.GroupTicks = now.GroupTicks;
      state.Initialized = true;
      double initCap = Math.Min(70.0, hardCapPercent);
      uint initUnits = (uint)Math.Max(100, Math.Min(7000, Math.Round(initCap * 100.0)));
      if (initUnits != now.Rate) {
        SetRate(group, initUnits);
        VerifyGroupHardCap(group);
        now.Rate = initUnits;
        result.CpuRatePercent = now.Rate / 100.0;
      }
      return result;
    }
    long totalDelta = now.Total - state.Total;
    long idleDelta = now.Idle - state.Idle;
    long groupDelta = now.GroupTicks - state.GroupTicks;
    state.Idle = now.Idle;
    state.Total = now.Total;
    state.GroupTicks = now.GroupTicks;
    if (totalDelta > 0) {
      result.ValidDelta = true;
      double busy = 100.0 * (totalDelta - idleDelta) / totalDelta;
      if (busy < 0) busy = 0;
      if (busy > 100) busy = 100;
      double groupPct = 100.0 * groupDelta / totalDelta;
      if (groupPct < 0) groupPct = 0;
      result.MachineBusyPercent = busy;
      result.GroupCpuPercent = groupPct;
      result.OtherCpuPercent = Math.Max(0.0, busy - groupPct);
    }

    if (step && result.ValidDelta) {
      double other = Math.Max(0.0, result.MachineBusyPercent - result.GroupCpuPercent);
      double ceiling = Math.Min(70.0, hardCapPercent);
      double target = Math.Min(ceiling, Math.Max(1.0, 75.0 - other));
      double prevRate = now.Rate / 100.0;
      if (result.MachineBusyPercent >= 90.0) target = Math.Max(1.0, Math.Min(target, prevRate * 0.5));
      else if (result.MachineBusyPercent >= 80.0) target = Math.Max(1.0, Math.Min(target, prevRate * 0.75));
      double nextRate = Math.Max(1.0, Math.Min(prevRate + 5.0, target));
      nextRate = Math.Min(nextRate, ceiling);
      uint units = (uint)Math.Max(100, Math.Min(7000, Math.Round(nextRate * 100.0)));
      if (units != now.Rate) {
        SetRate(group, units);
        VerifyGroupHardCap(group);
        now.Rate = units;
      }
      result.CpuRatePercent = now.Rate / 100.0;
    }
    return result;
  }

  public static uint GroupActiveProcesses(IntPtr group) {
    if (group == IntPtr.Zero) return 0;
    Accounting a;
    Check(QueryInformationJobObject(group, 1, out a, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
    return a.ActiveProcesses;
  }

  public static void TerminateGroup(IntPtr group, uint code) {
    if (group == IntPtr.Zero) return;
    Check(TerminateJobObject(group, code));
  }

  public static bool WaitForGroupEmpty(IntPtr group, int timeoutMs) {
    if (group == IntPtr.Zero) return true;
    Stopwatch sw = Stopwatch.StartNew();
    for (;;) {
      Accounting a;
      Check(QueryInformationJobObject(group, 1, out a, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
      if (a.ActiveProcesses == 0) return true;
      if (sw.ElapsedMilliseconds >= timeoutMs) return false;
      System.Threading.Thread.Sleep(25);
    }
  }

  public static IntPtr CloseGroup(IntPtr group) {
    if (group != IntPtr.Zero) CloseHandle(group);
    return IntPtr.Zero;
  }

  static void CleanupHandles(ref ProcessInfo child, ref IntPtr childJob, ref IntPtr group) {
    if (child.Thread != IntPtr.Zero) { CloseHandle(child.Thread); child.Thread = IntPtr.Zero; }
    if (child.Process != IntPtr.Zero) { CloseHandle(child.Process); child.Process = IntPtr.Zero; }
    if (childJob != IntPtr.Zero) { CloseHandle(childJob); childJob = IntPtr.Zero; }
    if (group != IntPtr.Zero) { CloseHandle(group); group = IntPtr.Zero; }
  }

  public static XiaowangJobMetrics RunChild(string command, string cancelFile, string groupName, int sampleIntervalMs) {
    IntPtr group = IntPtr.Zero, childJob = IntPtr.Zero;
    ProcessInfo child = new ProcessInfo();
    var m = new XiaowangJobMetrics {
      LogicalCpus = Environment.ProcessorCount,
      CpuSamples1s = new List<double>(),
      CpuCoreSecondsIntervals = new List<double>(),
      MachineBusySamples1s = new List<double>()
    };
    try {
      // ---- Phase 1: guards and suspended creation. Any failure here means zero child instructions run. ----
      if (String.IsNullOrEmpty(command)) throw new ArgumentException("XIAOWANG_JOB_COMMAND is empty");
      if (sampleIntervalMs < 50 || sampleIntervalMs > 60000) throw new ArgumentOutOfRangeException("sampleIntervalMs");

      childJob = CreateJobObject(IntPtr.Zero, null);
      Check(childJob != IntPtr.Zero);
      SetKillOnClose(childJob);
      SetRate(childJob, MaxRate); // private child job also caps its tree at <= 70%

      if (!String.IsNullOrEmpty(groupName)) {
        // OpenJobObject ONLY: never create a parent group from a child launcher, never SetRate on it.
        group = OpenJobObject(0x000F, false, groupName);
        if (group == IntPtr.Zero) {
          int openErr = Marshal.GetLastWin32Error();
          throw new Win32Exception(openErr, "OpenJobObject for parent CPU group failed with Win32 error " + openErr);
        }
        VerifyGroupHardCap(group);
      }

      var startup = new Startup {
        Size = Marshal.SizeOf(typeof(Startup)), Flags = 0x100,
        Stdin = GetStdHandle(-10), Stdout = GetStdHandle(-11), Stderr = GetStdHandle(-12)
      };
      Check(CreateProcess(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, CreateSuspended, IntPtr.Zero, null, ref startup, out child));

      // ---- Phase 2: attach to parent group first, then private child job, then resume. ----
      try {
        if (group != IntPtr.Zero) {
          bool member = false;
          if (!IsProcessInJob(child.Process, group, out member)) {
            int qerr = Marshal.GetLastWin32Error();
            throw new Win32Exception(qerr, "IsProcessInJob failed with Win32 error " + qerr);
          }
          if (!member && !AssignProcessToJobObject(group, child.Process)) {
            int aerr = Marshal.GetLastWin32Error();
            throw new Win32Exception(aerr, "AssignProcessToJobObject(parent group) failed with Win32 error " + aerr);
          }
        }
        if (!AssignProcessToJobObject(childJob, child.Process)) {
          int cerr = Marshal.GetLastWin32Error();
          throw new Win32Exception(cerr, "AssignProcessToJobObject(child job) failed with Win32 error " + cerr);
        }
        Check(ResumeThread(child.Thread) != uint.MaxValue);
        m.Started = true;
      } catch {
        if (child.Process != IntPtr.Zero) {
          TerminateProcess(child.Process, 1);
          WaitForSingleObject(child.Process, 5000);
        }
        throw;
      }

      // ---- Phase 3: run loop, cancellation, cleanup. Exceptions here never write fake clean metrics. ----
      try {
        uint code = 0;
        long lastSampleMs = 0;
        Stopwatch sw = Stopwatch.StartNew();
        Accounting prevAcc;
        long prevIdle, prevKernel, prevUser;
        Check(GetSystemTimes(out prevIdle, out prevKernel, out prevUser));
        Check(QueryInformationJobObject(childJob, 1, out prevAcc, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));

        for (;;) {
          uint status = WaitForSingleObject(child.Process, 100);
          if (status == WaitObject0) {
            Check(GetExitCodeProcess(child.Process, out code));
            break;
          }
          if (status != StillRunning) throw new Win32Exception(Marshal.GetLastWin32Error());
          if (!String.IsNullOrEmpty(cancelFile) && File.Exists(cancelFile)) {
            code = 130;
            break;
          }
          long nowMs = sw.ElapsedMilliseconds;
          long intervalMs = nowMs - lastSampleMs;
          if (intervalMs >= sampleIntervalMs) {
            RecordChildSample(childJob, ref prevAcc, ref prevIdle, ref prevKernel, ref prevUser, intervalMs, m);
            lastSampleMs = nowMs;
          }
        }

        Check(TerminateJobObject(childJob, code));
        int attempts = 0;
        Accounting accounting;
        for (;;) {
          Check(QueryInformationJobObject(childJob, 1, out accounting, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
          if (accounting.ActiveProcesses == 0) break;
          if (attempts++ >= 200) throw new InvalidOperationException("Child job descendants are still exiting after 5s");
          System.Threading.Thread.Sleep(25);
        }

        ExtendedLimits peak;
        Check(QueryInformationJobObject(childJob, 9, out peak, Marshal.SizeOf(typeof(ExtendedLimits)), IntPtr.Zero));
        m.CpuUserMs = accounting.UserTime / 10000.0;
        m.CpuKernelMs = accounting.KernelTime / 10000.0;
        m.CoreSeconds = (m.CpuUserMs + m.CpuKernelMs) / 1000.0;
        m.PeakCommittedBytes = peak.PeakJobMemory.ToUInt64();
        m.TotalProcesses = accounting.TotalProcesses;
        m.ActiveProcesses = accounting.ActiveProcesses;
        m.ExitCode = unchecked((int)code);
        m.CpuRatePercent = (group != IntPtr.Zero ? QueryCpuLimit(group) : QueryCpuLimit(childJob)).Rate / 100.0;
        return m;
      } catch {
        try { TerminateJobObject(childJob, 130); } catch { }
        throw;
      }
    } catch (Exception ex) {
      if (m.Started) {
        CleanupHandles(ref child, ref childJob, ref group);
        throw; // post-launch failure: cleanup unconfirmed unless proven; child-guard keeps lease protected
      }
      try {
        if (childJob != IntPtr.Zero) {
          Accounting a;
          if (QueryInformationJobObject(childJob, 1, out a, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) {
            m.TotalProcesses = a.TotalProcesses;
            m.ActiveProcesses = a.ActiveProcesses;
          }
        }
      } catch { }
      m.PreLaunchFailed = true;
      m.ExitCode = 2;
      m.ErrorMessage = ex.GetType().Name + ": " + ex.Message;
      CleanupHandles(ref child, ref childJob, ref group);
      return m;
    } finally {
      CleanupHandles(ref child, ref childJob, ref group);
    }
  }

  static void RecordChildSample(IntPtr childJob, ref Accounting prevAcc, ref long prevIdle, ref long prevKernel, ref long prevUser, long intervalMs, XiaowangJobMetrics m) {
    long idle, kernel, user;
    Check(GetSystemTimes(out idle, out kernel, out user));
    Accounting acc;
    Check(QueryInformationJobObject(childJob, 1, out acc, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
    long totalDelta = (kernel + user) - (prevKernel + prevUser);
    long idleDelta = idle - prevIdle;
    double coreSeconds = ((acc.UserTime - prevAcc.UserTime) + (acc.KernelTime - prevAcc.KernelTime)) / 10000000.0;
    if (coreSeconds < 0) coreSeconds = 0;
    double seconds = intervalMs / 1000.0;
    double pctOfMachine = seconds > 0 ? (100.0 * coreSeconds) / (seconds * m.LogicalCpus) : 0.0;
    double machineBusy = totalDelta > 0 ? Math.Max(0.0, Math.Min(100.0, 100.0 * (totalDelta - idleDelta) / totalDelta)) : 0.0;
    m.CpuSamples1s.Add(pctOfMachine);
    m.CpuCoreSecondsIntervals.Add(coreSeconds);
    m.MachineBusySamples1s.Add(machineBusy);
    prevAcc = acc;
    prevIdle = idle;
    prevKernel = kernel;
    prevUser = user;
  }
}
'@

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-JsonAtomic([string]$Path, $Object) {
  $json = $Object | ConvertTo-Json -Compress
  $tmp = $Path + '.tmp'
  try {
    [System.IO.File]::WriteAllText($tmp, $json, $script:Utf8NoBom)
    if ([System.IO.File]::Exists($Path)) {
      try {
        [System.IO.File]::Replace($tmp, $Path, [NullString]::Value)
      } catch {
        Move-Item -LiteralPath $tmp -Destination $Path -Force -ErrorAction Stop
      }
    } else {
      [System.IO.File]::Move($tmp, $Path)
    }
  } finally {
    if ([System.IO.File]::Exists($tmp)) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
  }
}

function Write-GroupState {
  param(
    [string]$Path,
    [bool]$Ready,
    [int]$ControllerPid,
    [long]$ControllerStartedAt,
    [string]$GroupNameHash,
    [double]$HardCapPercent,
    [double]$CpuRatePercent,
    [double]$BusyPercent,
    [double]$GroupCpuPercent,
    [double]$OtherCpuPercent,
    [int]$ActiveProcesses,
    [long]$At,
    [long]$Seq,
    [bool]$Draining,
    [bool]$ProtectedFailure,
    [bool]$Exited,
    [string]$ErrorText = ''
  )
  $obj = [ordered]@{
    ready = $Ready
    controllerPid = $ControllerPid
    controllerStartedAt = $ControllerStartedAt
    groupNameHash = $GroupNameHash
    hardCapPercent = [Math]::Round($HardCapPercent, 4)
    cpuRatePercent = [Math]::Round($CpuRatePercent, 4)
    busyPercent = [Math]::Round($BusyPercent, 3)
    groupCpuPercent = [Math]::Round($GroupCpuPercent, 3)
    otherCpuPercent = [Math]::Round($OtherCpuPercent, 3)
    activeProcesses = $ActiveProcesses
    at = $At
    seq = $Seq
    draining = $Draining
    protectedFailure = $ProtectedFailure
    exited = $Exited
  }
  if ($ErrorText) { $obj['error'] = $ErrorText }
  Write-JsonAtomic -Path $Path -Object $obj
}

function ConvertFrom-InvariantDouble([string]$Text, [double]$Default) {
  if ([string]::IsNullOrWhiteSpace($Text)) { return $Default }
  return [double]::Parse($Text, [System.Globalization.CultureInfo]::InvariantCulture)
}

if ($Mode -eq 'GroupController') {
  $statePath = $env:XIAOWANG_GROUP_STATE
  $stopPath = $env:XIAOWANG_GROUP_STOP
  $groupName = $env:XIAOWANG_CPU_GROUP
  $groupHandle = [IntPtr]::Zero
  $seq = 0L
  $controllerPid = [System.Diagnostics.Process]::GetCurrentProcess().Id
  $controllerStartedAt = [XiaowangJob]::CurrentProcessStartedAtMs()
  $groupHash = if ($groupName) { [XiaowangJob]::Sha256Hex16($groupName) } else { '' }
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if ([string]::IsNullOrWhiteSpace($statePath)) { throw 'XIAOWANG_GROUP_STATE is required' }
    if ([string]::IsNullOrWhiteSpace($stopPath)) { throw 'XIAOWANG_GROUP_STOP is required' }
    if ([string]::IsNullOrWhiteSpace($groupName)) { throw 'XIAOWANG_CPU_GROUP is required' }
    $parentPid = 0
    if (-not [int]::TryParse($env:XIAOWANG_GROUP_PARENT_PID, [ref]$parentPid) -or $parentPid -le 0) {
      throw 'XIAOWANG_GROUP_PARENT_PID is invalid'
    }
    $parentStart = ConvertFrom-InvariantDouble $env:XIAOWANG_GROUP_PARENT_START 0.0
    if ($parentStart -le 0) { throw 'XIAOWANG_GROUP_PARENT_START is invalid' }
    $hardCap = ConvertFrom-InvariantDouble $env:XIAOWANG_GROUP_HARD_CAP 70.0
    if ([double]::IsNaN($hardCap) -or [double]::IsInfinity($hardCap) -or $hardCap -le 0 -or $hardCap -gt 70) {
      throw 'XIAOWANG_GROUP_HARD_CAP must be within (0, 70]'
    }
    $drainTimeoutMs = 10000
    if (-not [string]::IsNullOrWhiteSpace($env:XIAOWANG_GROUP_DRAIN_TIMEOUT_MS)) {
      $parsedDrain = 10000
      if ([int]::TryParse($env:XIAOWANG_GROUP_DRAIN_TIMEOUT_MS, [ref]$parsedDrain) -and $parsedDrain -gt 0) { $drainTimeoutMs = $parsedDrain }
    }

    if (Test-Path -LiteralPath $stopPath) { Remove-Item -LiteralPath $stopPath -Force -ErrorAction SilentlyContinue }

    $groupHandle = [XiaowangJob]::CreateGroup($groupName, $hardCap)
    $holder = [XiaowangJob]::NewCounterHolder()
    $sample = [XiaowangJob]::ReadGroup($groupHandle, $holder, $hardCap, $false)
    $seq = 1
    Write-GroupState -Path $statePath -Ready $true -ControllerPid $controllerPid -ControllerStartedAt $controllerStartedAt `
      -GroupNameHash $groupHash -HardCapPercent $hardCap -CpuRatePercent $sample.CpuRatePercent `
      -BusyPercent $sample.MachineBusyPercent -GroupCpuPercent $sample.GroupCpuPercent -OtherCpuPercent $sample.OtherCpuPercent `
      -ActiveProcesses ([int]$sample.ActiveProcesses) -At ([XiaowangJob]::NowEpochMs()) -Seq $seq -Draining $false -ProtectedFailure $false -Exited $false

    $nextTick = 300L
    $parentDeadSince = $null
    $stopSince = $null

    :mainLoop while ($true) {
      $sleepMs = $nextTick - $clock.ElapsedMilliseconds
      if ($sleepMs -gt 0) { [System.Threading.Thread]::Sleep([int]$sleepMs) }
      $nowElapsed = $clock.ElapsedMilliseconds
      $nextTick += 300
      if ($nextTick -le $nowElapsed) { $nextTick = $nowElapsed + 300 }

      # Parent identity check: dead/reused parent for 3 continuous seconds triggers orphan cleanup.
      if ([XiaowangJob]::IsParentAlive($parentPid, $parentStart)) {
        $parentDeadSince = $null
      } elseif ($null -eq $parentDeadSince) {
        $parentDeadSince = $nowElapsed
      }

      $stopRequested = $false
      if (Test-Path -LiteralPath $stopPath) { $stopRequested = $true }
      if ($stopRequested) {
        if ($null -eq $stopSince) { $stopSince = $nowElapsed }
      } else {
        $stopSince = $null
      }

      if ($null -ne $parentDeadSince -and ($nowElapsed - $parentDeadSince) -ge 3000) {
        try { [XiaowangJob]::TerminateGroup($groupHandle, 130) } catch { }
        $empty = $false
        try { $empty = [XiaowangJob]::WaitForGroupEmpty($groupHandle, 5000) } catch { $empty = $false }
        $active = 0
        try { $active = [int][XiaowangJob]::GroupActiveProcesses($groupHandle) } catch { $active = -1 }
        $seq++
        Write-GroupState -Path $statePath -Ready $false -ControllerPid $controllerPid -ControllerStartedAt $controllerStartedAt `
          -GroupNameHash $groupHash -HardCapPercent $hardCap -CpuRatePercent 0 -BusyPercent 0 -GroupCpuPercent 0 -OtherCpuPercent 0 `
          -ActiveProcesses $active -At ([XiaowangJob]::NowEpochMs()) -Seq $seq -Draining $false -ProtectedFailure (-not $empty) -Exited $true
        $groupHandle = [XiaowangJob]::CloseGroup($groupHandle)
        if ($empty) { exit 0 } else { exit 3 }
      }

      if ($stopRequested) {
        $activeNow = 0
        try { $activeNow = [int][XiaowangJob]::GroupActiveProcesses($groupHandle) } catch { $activeNow = -1 }
        if ($activeNow -eq 0) {
          $seq++
          Write-GroupState -Path $statePath -Ready $false -ControllerPid $controllerPid -ControllerStartedAt $controllerStartedAt `
            -GroupNameHash $groupHash -HardCapPercent $hardCap -CpuRatePercent 0 -BusyPercent 0 -GroupCpuPercent 0 -OtherCpuPercent 0 `
            -ActiveProcesses 0 -At ([XiaowangJob]::NowEpochMs()) -Seq $seq -Draining $false -ProtectedFailure $false -Exited $true
          $groupHandle = [XiaowangJob]::CloseGroup($groupHandle)
          exit 0
        }
        if ($null -ne $stopSince -and ($nowElapsed - $stopSince) -ge $drainTimeoutMs) {
          try { [XiaowangJob]::TerminateGroup($groupHandle, 130) } catch { }
          $empty = $false
          try { $empty = [XiaowangJob]::WaitForGroupEmpty($groupHandle, 5000) } catch { $empty = $false }
          $active = 0
          try { $active = [int][XiaowangJob]::GroupActiveProcesses($groupHandle) } catch { $active = -1 }
          $seq++
          Write-GroupState -Path $statePath -Ready $false -ControllerPid $controllerPid -ControllerStartedAt $controllerStartedAt `
            -GroupNameHash $groupHash -HardCapPercent $hardCap -CpuRatePercent 0 -BusyPercent 0 -GroupCpuPercent 0 -OtherCpuPercent 0 `
            -ActiveProcesses $active -At ([XiaowangJob]::NowEpochMs()) -Seq $seq -Draining $false -ProtectedFailure (-not $empty) -Exited $true
          $groupHandle = [XiaowangJob]::CloseGroup($groupHandle)
          if ($empty) { exit 0 } else { exit 3 }
        }
      }

      try {
        $draining = ($stopRequested -eq $true)
        $sample = [XiaowangJob]::ReadGroup($groupHandle, $holder, $hardCap, $true)
        $seq++
        Write-GroupState -Path $statePath -Ready $true -ControllerPid $controllerPid -ControllerStartedAt $controllerStartedAt `
          -GroupNameHash $groupHash -HardCapPercent $hardCap -CpuRatePercent $sample.CpuRatePercent `
          -BusyPercent $sample.MachineBusyPercent -GroupCpuPercent $sample.GroupCpuPercent -OtherCpuPercent $sample.OtherCpuPercent `
          -ActiveProcesses ([int]$sample.ActiveProcesses) -At ([XiaowangJob]::NowEpochMs()) -Seq $seq -Draining $draining -ProtectedFailure $false -Exited $false
      } catch {
        $errText = $_.Exception.GetBaseException().Message
        try {
          $activeFail = [int][XiaowangJob]::GroupActiveProcesses($groupHandle)
        } catch { $activeFail = -1 }
        $seq++
        try {
          Write-GroupState -Path $statePath -Ready $false -ControllerPid $controllerPid -ControllerStartedAt $controllerStartedAt `
            -GroupNameHash $groupHash -HardCapPercent $hardCap -CpuRatePercent 0 -BusyPercent 0 -GroupCpuPercent 0 -OtherCpuPercent 0 `
            -ActiveProcesses $activeFail -At ([XiaowangJob]::NowEpochMs()) -Seq $seq -Draining $false -ProtectedFailure $true -Exited $true -ErrorText $errText
        } catch { }
        try { [XiaowangJob]::TerminateGroup($groupHandle, 130) } catch { }
        try { [void][XiaowangJob]::WaitForGroupEmpty($groupHandle, 5000) } catch { }
        $groupHandle = [XiaowangJob]::CloseGroup($groupHandle)
        [Console]::Error.WriteLine('Group controller fail-closed: ' + $errText)
        exit 3
      }
    }
  } catch {
    $errText = $_.Exception.GetBaseException().Message
    if ($groupHandle -ne [IntPtr]::Zero) {
      try { $groupHandle = [XiaowangJob]::CloseGroup($groupHandle) } catch { }
    }
    if (-not [string]::IsNullOrWhiteSpace($statePath)) {
      try {
        $seq++
        Write-GroupState -Path $statePath -Ready $false -ControllerPid $controllerPid -ControllerStartedAt $controllerStartedAt `
          -GroupNameHash $groupHash -HardCapPercent 0 -CpuRatePercent 0 -BusyPercent 0 -GroupCpuPercent 0 -OtherCpuPercent 0 `
          -ActiveProcesses 0 -At ([XiaowangJob]::NowEpochMs()) -Seq $seq -Draining $false -ProtectedFailure $true -Exited $true -ErrorText $errText
      } catch { }
    }
    [Console]::Error.WriteLine('Group controller failed to start: ' + $errText)
    exit 2
  }
}

# -Mode Child (default, compatible with legacy callers that pass no -Mode)
$command = $env:XIAOWANG_JOB_COMMAND
$cancelFile = $env:XIAOWANG_JOB_CANCEL
$groupName = $env:XIAOWANG_CPU_GROUP
# Never leak the parent group name down to the managed command's environment.
Remove-Item Env:\XIAOWANG_CPU_GROUP -ErrorAction SilentlyContinue
$doneFile = $env:XIAOWANG_JOB_DONE
$sampleIntervalMs = 1000
if (-not [string]::IsNullOrWhiteSpace($env:XIAOWANG_JOB_SAMPLE_INTERVAL_MS)) {
  $parsedInterval = 0
  if ([int]::TryParse($env:XIAOWANG_JOB_SAMPLE_INTERVAL_MS, [ref]$parsedInterval)) { $sampleIntervalMs = $parsedInterval }
}

$startedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
try {
  $result = [XiaowangJob]::RunChild($command, $cancelFile, $groupName, $sampleIntervalMs)
} catch {
  $errText = $_.Exception.GetBaseException().Message
  [Console]::Error.WriteLine('Managed child job failed: ' + $errText)
  exit 3
}

if ($result.PreLaunchFailed) {
  [Console]::Error.WriteLine('Managed child launch blocked before resume: ' + $result.ErrorMessage)
  if ($doneFile) {
    $emptyMetrics = [ordered]@{
      cpuUserMs = 0.0
      cpuKernelMs = 0.0
      coreSeconds = 0.0
      peakCommittedBytes = [uint64]0
      totalProcesses = [int]$result.TotalProcesses
      activeProcesses = [int]$result.ActiveProcesses
      cpuRatePercent = 0.0
      cpuSamples1s = @()
      cpuCoreSecondsIntervals = @()
      machineBusySamples1s = @()
      intervalMs = $sampleIntervalMs
      startedAtMs = $startedAtMs
      finishedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      durationMs = 0
      wallMs = 0
      logicalCpus = [int]$result.LogicalCpus
      source = 'windows-job-object'
    }
    try { Write-JsonAtomic -Path $doneFile -Object $emptyMetrics } catch { }
  }
  exit 2
}

$finishedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$metrics = [ordered]@{
  cpuUserMs = $result.CpuUserMs
  cpuKernelMs = $result.CpuKernelMs
  coreSeconds = $result.CoreSeconds
  peakCommittedBytes = $result.PeakCommittedBytes
  totalProcesses = $result.TotalProcesses
  activeProcesses = $result.ActiveProcesses
  cpuRatePercent = $result.CpuRatePercent
  cpuSamples1s = @($result.CpuSamples1s)
  cpuCoreSecondsIntervals = @($result.CpuCoreSecondsIntervals)
  machineBusySamples1s = @($result.MachineBusySamples1s)
  intervalMs = $sampleIntervalMs
  startedAtMs = $startedAtMs
  finishedAtMs = $finishedAtMs
  durationMs = ($finishedAtMs - $startedAtMs)
  wallMs = ($finishedAtMs - $startedAtMs)
  logicalCpus = [int]$result.LogicalCpus
  source = 'windows-job-object'
}

try {
  if (-not $doneFile) { throw 'XIAOWANG_JOB_DONE is required' }
  Write-JsonAtomic -Path $doneFile -Object $metrics
} catch {
  [Console]::Error.WriteLine('Failed to write job metrics: ' + $_.Exception.GetBaseException().Message)
  exit 3
}
exit $result.ExitCode
