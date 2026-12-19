param(
  [Parameter(Mandatory = $true)][ValidateSet('get', 'set', 'mute', 'unmute', 'toggle-mute')][string]$Action,
  [int]$Value = 50
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr pNotify);
  int UnregisterControlChangeNotify(IntPtr pNotify);
  int GetChannelCount(out uint pnChan);
  int SetMasterVolumeLevel(float fLevelDB, Guid pguidEventContext);
  int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);
  int GetMasterVolumeLevel(out float pfLevelDB);
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int SetChannelVolumeLevel(uint nChannel, float fLevelDB, Guid pguidEventContext);
  int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, Guid pguidEventContext);
  int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
  int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);
  int GetMute(out bool pbMute);
  int GetVolumeStepInfo(out uint pnStep, out uint pnStepCount);
  int VolumeStepUp();
  int VolumeStepDown();
  int QueryHardwareSupport(out uint pdwHardwareSupport);
  int GetVolumeRange(out float pflVolumeMindB, out float pflVolumeMaxdB, out float pflVolumeIncrementdB);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
  int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
  int OpenPropertyStore(uint stgmAccess, out IntPtr ppProperties);
  int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
  int GetState(out uint pdwState);
}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(uint dataFlow, uint dwStateMask, out IntPtr ppDevices);
  int GetDefaultAudioEndpoint(uint dataFlow, uint role, out IMMDevice ppEndpoint);
}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
public static class AudioEndpoint {
  private static IAudioEndpointVolume GetEndpoint() {
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
    IMMDevice dev;
    int hr = enumerator.GetDefaultAudioEndpoint(0, 0, out dev);
    if (hr != 0) throw new System.ComponentModel.Win32Exception(hr);
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    object endpoint;
    hr = dev.Activate(ref iid, 23, IntPtr.Zero, out endpoint);
    if (hr != 0) throw new System.ComponentModel.Win32Exception(hr);
    return (IAudioEndpointVolume)endpoint;
  }
  public static float GetVolumeScalar() {
    float level;
    int hr = GetEndpoint().GetMasterVolumeLevelScalar(out level);
    if (hr != 0) throw new System.ComponentModel.Win32Exception(hr);
    return level;
  }
  public static bool GetMute() {
    bool mute;
    int hr = GetEndpoint().GetMute(out mute);
    if (hr != 0) throw new System.ComponentModel.Win32Exception(hr);
    return mute;
  }
  public static void SetVolumeScalar(float level) {
    int hr = GetEndpoint().SetMasterVolumeLevelScalar(level, Guid.Empty);
    if (hr != 0) throw new System.ComponentModel.Win32Exception(hr);
  }
  public static void SetMute(bool mute) {
    int hr = GetEndpoint().SetMute(mute, Guid.Empty);
    if (hr != 0) throw new System.ComponentModel.Win32Exception(hr);
  }
}
"@
function Get-State {
  $level = [AudioEndpoint]::GetVolumeScalar()
  $muted = [AudioEndpoint]::GetMute()
  return [pscustomobject]@{ volume = [math]::Round($level * 100); muted = $muted }
}
switch ($Action) {
  'get' { Get-State | ConvertTo-Json -Compress }
  'set' {
    $v = [Math]::Max(0, [Math]::Min(100, $Value)) / 100.0
    [AudioEndpoint]::SetVolumeScalar([float]$v)
    if ($Value -gt 0 -and [AudioEndpoint]::GetMute()) { [AudioEndpoint]::SetMute($false) }
    Get-State | ConvertTo-Json -Compress
  }
  'mute' { [AudioEndpoint]::SetMute($true); Get-State | ConvertTo-Json -Compress }
  'unmute' { [AudioEndpoint]::SetMute($false); Get-State | ConvertTo-Json -Compress }
  'toggle-mute' {
    [AudioEndpoint]::SetMute(-not [AudioEndpoint]::GetMute())
    Get-State | ConvertTo-Json -Compress
  }
}
