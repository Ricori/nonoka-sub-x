import { WindowService } from "../../bindings/github.com/Ricori/nonoka-x/desktop/internal/app/index.js";

export const desktopWindows = {
  switchAegDraft: WindowService.SwitchAegDraft,
  takeAegDraft: WindowService.TakeAegDraft,
  async prepareAeg() {
    try {
      await WindowService.PrepareAeg();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Aeg 暂不可用。请重试或在设置中选择 Nonoka 工作台。
${reason}`);
    }
  },
  openEditor: WindowService.OpenEditor,
  closeEditor: WindowService.CloseEditor,
  openVideoExport: WindowService.OpenVideoExport,
  openAegVideoExport: WindowService.OpenAegVideoExport,
  videoExportDraft: WindowService.VideoExportDraft,
  chooseVideoExportDir: WindowService.ChooseVideoExportDir,
  resetVideoExportDir: WindowService.ResetVideoExportDir,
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
