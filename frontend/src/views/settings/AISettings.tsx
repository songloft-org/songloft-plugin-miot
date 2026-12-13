import {
  displayText,
  usePageState,
  NativeView,
  classes,
  styleObject,
  renderItems,
} from '../../page-state';
import AIModelSettings from './AIModelSettings.tsx';
import ChatSettings from './ChatSettings.tsx';
const pageState = {
  name: 'AISettings',
  createState(input, {}) {
    const bindings = { AIModelSettings, ChatSettings };
    return bindings;
  },
};
export default function AISettings(props: any) {
  const vm = usePageState(pageState, props);
  return (
    <>
      <NativeView className="ai-settings">
        <NativeView className="ai-settings-intro">
          <text>
            先配置默认模型连接，再分别开启口令分析或 AI
            对话。两项功能可使用不同模型和超时。
          </text>
        </NativeView>
        <NativeView className="ai-settings-intro">
          <text>
            部分音箱已支持原生大模型问答，具体能力因型号和固件而异。若想把未带问答触发词的提问留给音箱，可关闭
            AI 对话中的「无需触发词也交给 AI」和「允许连续追问」。
          </text>
        </NativeView>
        <AIModelSettings></AIModelSettings>
        <ChatSettings active={props.active} />
      </NativeView>
    </>
  );
}
