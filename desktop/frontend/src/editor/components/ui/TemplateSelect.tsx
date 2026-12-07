import { CustomSelect } from '../../../components/CustomSelect';
import { CUSTOM_LOOK, templateLabel, templateNames } from '../../lib/styleEdit';
import { modalStore } from '../../store/uiStore';

/** 样式名里不可能有换行，拿它开头就不会和真模板撞名 */
const MANAGE = "\nmanage";

/** 选样式模板的下拉；follow 给了就多一项「跟随轨道」（值为空串） */
export function TemplateSelect({ value, ariaLabel, follow, onPick }: {
  value: string; ariaLabel: string; follow?: string; onPick(value: string): void;
}) {
  const options = [
    ...(follow !== undefined ? [{ value: "", label: follow }] : []),
    ...templateNames().map(name => ({ value: name, label: templateLabel(name) })),
    { value: MANAGE, label: "管理模板…" },
  ];
  return <CustomSelect className="sd-select" ariaLabel={ariaLabel} value={value} options={options}
    placeholder={CUSTOM_LOOK}
    onChange={picked => {
      if (picked === MANAGE) modalStore.set({ stylesOpen: true });
      else onPick(picked);
    }} />;
}
