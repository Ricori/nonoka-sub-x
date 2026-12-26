import { WindowService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/app/index.js";

export const desktopWindows = {
  switchAegDraft: WindowService.SwitchAegDraft,
  takeAegDraft: WindowService.TakeAegDraft,
  openEditor: WindowService.OpenEditor,
  closeEditor: WindowService.CloseEditor,
  openVideoExport: WindowService.OpenVideoExport,
  openAegVideoExport: WindowService.OpenAegVideoExport,
  videoExportDraft: WindowService.VideoExportDraft,
  runVideoExport: WindowService.RunVideoExport,
  closeVideoExport: WindowService.CloseVideoExport,
  openOnboarding: WindowService.OpenOnboarding,
  completeOnboarding: WindowService.CompleteOnboarding,
  showHome: WindowService.ShowHome,
  requestQuit: WindowService.RequestQuit,
  cancelQuit: WindowService.CancelQuit,
  minimizeToTray: WindowService.MinimizeToTray,
  openRuntimeSettings: WindowService.OpenRuntimeSettings,
  pickScreenColor: WindowService.PickScreenColor,
};
