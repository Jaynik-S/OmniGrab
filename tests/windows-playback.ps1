# Optional integration test for the Windows MP4 source and H.264 decoder.
# PowerShell 7 on Windows. Compare matching source material in presentation order.
param(
    [Parameter(Mandatory)][string]$Reference,
    [Parameter(Mandatory)][string]$Candidate,
    [ValidateRange(2, 1000000)][int]$Frames = 1600
)
$ErrorActionPreference = 'Stop'
Add-Type -CompilerOptions '/unsafe' -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;

public static unsafe class MediaFoundationTiming {
    [DllImport("mfplat.dll")] static extern int MFStartup(int version, int flags);
    [DllImport("mfplat.dll")] static extern int MFShutdown();
    [DllImport("mfplat.dll")] static extern int MFCreateMediaType(out IntPtr type);
    [DllImport("mfreadwrite.dll", CharSet = CharSet.Unicode)]
    static extern int MFCreateSourceReaderFromURL(string path, IntPtr attr, out IntPtr reader);

    // Only call the public COM methods needed by the synchronous source reader.
    static void SetGuid(IntPtr type, Guid key, Guid value) {
        var set = (delegate* unmanaged[Stdcall]<IntPtr, Guid*, Guid*, int>)(*(IntPtr**)type)[24]; // IMFAttributes::SetGUID
        Marshal.ThrowExceptionForHR(set(type, &key, &value));
    }

    public static long[] Read(string path, int count) {
        const int AllStreams = -2, Video = -4, End = 2;
        Marshal.ThrowExceptionForHR(MFStartup(0x20070, 0));
        IntPtr reader = IntPtr.Zero;
        try {
            Marshal.ThrowExceptionForHR(MFCreateSourceReaderFromURL(path, IntPtr.Zero, out reader));
            var methods = *(IntPtr**)reader;
            var select = (delegate* unmanaged[Stdcall]<IntPtr, int, int, int>)methods[4];
            var setType = (delegate* unmanaged[Stdcall]<IntPtr, int, IntPtr, IntPtr, int>)methods[7];
            var readSample = (delegate* unmanaged[Stdcall]<IntPtr, int, int, int*, int*, long*, IntPtr*, int>)methods[9];
            Marshal.ThrowExceptionForHR(select(reader, AllStreams, 0));
            Marshal.ThrowExceptionForHR(select(reader, Video, 1));
            IntPtr type;
            Marshal.ThrowExceptionForHR(MFCreateMediaType(out type));
            try {
                // Request decoded NV12 frames. Compressed packets can legitimately have out-of-order PTS.
                SetGuid(type, new Guid("48eba18e-f8c9-4687-bf11-0a74c9f96a8f"), new Guid("73646976-0000-0010-8000-00aa00389b71"));
                SetGuid(type, new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5"), new Guid("3231564e-0000-0010-8000-00aa00389b71"));
                Marshal.ThrowExceptionForHR(setType(reader, Video, IntPtr.Zero, type));
            } finally { Marshal.Release(type); }
            var times = new List<long>();
            while (times.Count < count) {
                int stream, flags;
                long time;
                IntPtr sample;
                Marshal.ThrowExceptionForHR(readSample(reader, Video, 0, &stream, &flags, &time, &sample));
                if (sample != IntPtr.Zero) {
                    Marshal.Release(sample);
                    times.Add(time);
                }
                if ((flags & End) != 0) break;
            }
            return times.ToArray();
        } finally {
            if (reader != IntPtr.Zero) Marshal.Release(reader);
            MFShutdown();
        }
    }
}
"@

$expected = [MediaFoundationTiming]::Read((Resolve-Path -LiteralPath $Reference).Path, $Frames)
$actual = [MediaFoundationTiming]::Read((Resolve-Path -LiteralPath $Candidate).Path, $Frames)
if ($expected.Length -lt 2 -or $expected.Length -ne $actual.Length) {
    throw "Frame counts differ or too few frames decoded ($($expected.Length), $($actual.Length))"
}
$reversals = 0
$maxError = 0L
for ($i = 1; $i -lt $actual.Length; $i++) {
    if ($actual[$i] -le $actual[$i-1]) { $reversals++ }
    $difference = ($actual[$i] - $actual[0]) - ($expected[$i] - $expected[0])
    $maxError = [Math]::Max($maxError, [Math]::Abs($difference))
}
[PSCustomObject]@{ Frames = $actual.Length; NonIncreasingTimes = $reversals; MaxRelativeErrorMs = $maxError / 10000 } | ConvertTo-Json
if ($reversals -or $maxError -gt 10000) { throw 'Decoded timestamps diverged from the reference by more than 1 ms or failed to advance.' }
