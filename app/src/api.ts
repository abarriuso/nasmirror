import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type {
  DriveWhereabouts,
  EndpointStatus,
  HistoryEntry,
  JobEvent,
  JobRequest,
  Profile,
  VerifyOutcome,
  WakeOutcome,
} from './types'

const EVENT_CHANNEL = 'nasmirror://job'

export const api = {
  listProfiles: () => invoke<Profile[]>('list_profiles'),
  saveProfile: (profile: Profile) => invoke<Profile[]>('save_profile', { profile }),
  deleteProfile: (id: string) => invoke<Profile[]>('delete_profile', { id }),
  openLogDir: () => invoke<void>('open_log_dir'),
  listHistory: () => invoke<HistoryEntry[]>('list_history'),
  readLog: (id: string) => invoke<string>('read_log', { id }),
  deleteHistoryEntry: (id: string) => invoke<HistoryEntry[]>('delete_history_entry', { id }),
  startJob: (request: JobRequest) => invoke<string>('start_job', { request }),
  cancelJob: (jobId: string) => invoke<boolean>('cancel_job', { jobId }),
  endpointStatus: (path: string) => invoke<EndpointStatus>('endpoint_status', { path }),
  wakeDevice: (profile: Profile, wakeId: string) => invoke<WakeOutcome>('wake_device', { profile, wakeId }),
  cancelWake: (wakeId: string) => invoke<boolean>('cancel_wake', { wakeId }),
  locateDestination: (profile: Profile) => invoke<DriveWhereabouts>('locate_destination', { profile }),
  adoptDestinationDrive: (id: string) => invoke<Profile[]>('adopt_destination_drive', { id }),
  ejectDrive: (path: string) => invoke<void>('eject_drive', { path }),
  verifyCopy: (profile: Profile, password: string, resticPassword: string, full: boolean, verifyId: string) =>
    invoke<VerifyOutcome>('verify_copy', { profile, password, resticPassword, full, verifyId }),
  cancelVerify: (verifyId: string) => invoke<boolean>('cancel_verify', { verifyId }),
}

export function onJobEvent(handler: (event: JobEvent) => void): Promise<UnlistenFn> {
  return listen<JobEvent>(EVENT_CHANNEL, (e) => handler(e.payload))
}
