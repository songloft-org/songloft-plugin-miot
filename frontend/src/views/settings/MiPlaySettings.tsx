import {
  NativeView, computed, onMounted, onUnmounted, reactive, ref, usePageState, watch,
} from "../../page-state";
import { get, post, put } from "../../api";
import { messageOf, notify, state } from "../../store";
import { SettingRow, SlButton, SlInput, SlSelect } from "../../ui/native";

interface Settings {
  enabled: boolean;
  target: string;
  name: string;
  address: string;
  phone: string;
  controlPort: number;
  speakerAddress: string;
}
interface Status {
  config: Settings;
  targets: { key: string; name: string; count: number; available: boolean; error: string }[];
  supported: boolean;
  running: boolean;
  connected: boolean;
  dispatched: boolean;
  maxReaders: number;
  frames: number;
  bytes: number;
  readers: number;
  volume: number | null;
  error: string;
}

const pageState = {
  name: "MiPlaySettings",
  createState(input) {
    const form = reactive({ target: "", name: "", address: "", phone: "", speakerAddress: "", controlPort: 8899 as number | string });
    const status = ref<Status | null>(null);
    const pending = ref("");
    const error = ref("");
    const targets = computed(() => (status.value?.targets ?? [])
      .filter(t => t.available)
      .map(t => ({ value: t.key, label: t.count > 1 ? t.name + " · " + t.count + " 台" : t.name })));
    const phase = computed(() => {
      const s = status.value;
      if (!s) return "正在读取";
      if (!s.supported) return "请升级 Songloft";
      if (!s.running) return s.config.enabled ? "接收已中断" : "已关闭";
      if (!s.connected) return "等待投放";
      if (s.readers > 0) return "音箱正在拉流";
      if (s.dispatched) return "等待音箱拉流";
      return s.frames ? "正在接收音频" : "手机已连接";
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    let disposed = false;

    function apply(result: Status) {
      // A background status response must not overwrite an in-progress edit.
      if (!status.value || result.running) {
        const { target, name, address, phone, speakerAddress, controlPort } = result.config;
        const ip = /^https?:\/\/([\d.]+)(?:[:/]|$)/.exec(state.config.server_host || "")?.[1];
        Object.assign(form, { target, name, address: address || ip || "", phone, speakerAddress, controlPort: controlPort || 8899 });
      }
      status.value = result;
    }
    // 端口保留用户输入的原文：留空交给后端用默认端口，其余原样交给后端校验，
    // 避免非法输入被静默回落成默认端口。
    function payload() {
      const { controlPort, ...rest } = form;
      const port = String(controlPort).trim();
      return port === "" ? rest : { ...rest, controlPort: /^\d+$/.test(port) ? Number(port) : port };
    }
    function schedule() {
      clearTimeout(timer);
      if (!disposed && input.active !== false && status.value?.running) {
        timer = setTimeout(() => void refresh(), 4000);
      }
    }
    async function refresh() {
      if (disposed || input.active === false || pending.value) return;
      const id = ++revision;
      try {
        const result = await get<Status>("/miplay/config");
        if (disposed || id !== revision) return;
        apply(result);
        error.value = "";
      } catch (e) {
        if (!disposed && id === revision) error.value = messageOf(e);
      } finally {
        if (id === revision) schedule();
      }
    }
    async function act(action: "check" | "start" | "stop") {
      if (!status.value || disposed || input.active === false || pending.value) return;
      if (action !== "stop" && !status.value.supported) return;
      ++revision;
      clearTimeout(timer);
      error.value = "";
      pending.value = action;
      try {
        if (action === "check") {
          const info = await post<{ preset: string }>("/miplay/check", payload());
          if (!disposed && input.active !== false) notify("网卡和宿主转码检查通过 · " + info.preset, "success");
        } else {
          const result = await put<Status>("/miplay/config",
            action === "stop" ? { enabled: false } : { ...payload(), enabled: true });
          if (!disposed) apply(result);
        }
      } catch (e) {
        if (disposed) return;
        const failure = messageOf(e);
        if (action !== "check") {
          // A lost response may follow a completed write. Read back before retry.
          try {
            const result = await get<Status>("/miplay/config");
            if (!disposed) apply(result);
          } catch (readError) {
            if (!disposed) {
              status.value = null;
              error.value = failure + "。重新读取失败，" + messageOf(readError);
            }
            return;
          }
        }
        if (!disposed) error.value = failure;
      } finally {
        pending.value = "";
        schedule();
      }
    }
    onMounted(() => void refresh());
    watch(() => input.active, active => {
      ++revision;
      clearTimeout(timer);
      if (active !== false) void refresh();
    });
    onUnmounted(() => {
      disposed = true;
      ++revision;
      clearTimeout(timer);
    });
    return { form, status, pending, error, phase, targets, refresh, act };
  },
};

export default function MiPlaySettings(props: { active?: boolean }) {
  const vm = usePageState(pageState, props);
  const status = vm.status as Status | null;
  const disabled = !!vm.pending || !!status?.running;
  return (
    <NativeView className="form-body dlna-form-body">
      {status ? (
        <SettingRow title="接收状态" subtitle={vm.phase} />
      ) : null}
      {vm.error || status?.error ? (
        <NativeView className="receiver-error" aria-live="polite">
          <text>{vm.error || status?.error}</text>
        </NativeView>
      ) : null}
      {status?.supported ? (
        <>
          <SettingRow title="目标音箱或分组" stacked
            subtitle={status.targets.some(t => t.count > status.maxReaders)
              ? "当前宿主最多同时给 " + status.maxReaders + " 台音箱供流，已隐藏更大的分组。" : undefined}>
            <SlSelect
              aria-label="妙播目标"
              options={vm.targets}
              modelValue={vm.form.target}
              disabled={disabled}
              placeholder={vm.targets.length ? "请选择" : "暂无可用的已管理音箱"}
              onUpdateModelValue={(value: string) => { vm.form.target = value; }}
            />
          </SettingRow>
          <SettingRow title="妙播名称" stacked>
            <SlInput
              aria-label="妙播名称"
              modelValue={vm.form.name}
              disabled={disabled}
              onUpdateModelValue={(value: string) => { vm.form.name = value; }}
            />
          </SettingRow>
          <SettingRow title="服务器局域网 IPv4" stacked>
            <SlInput
              aria-label="妙播服务器地址"
              modelValue={vm.form.address}
              disabled={disabled}
              onUpdateModelValue={(value: string) => { vm.form.address = value; }}
            />
          </SettingRow>
          <SettingRow title="音箱访问服务器的 IPv4" stacked>
            <SlInput
              aria-label="音箱访问服务器的 IPv4 地址"
              placeholder="留空使用服务器局域网 IPv4"
              modelValue={vm.form.speakerAddress}
              disabled={disabled}
              onUpdateModelValue={(value: string) => { vm.form.speakerAddress = value; }}
            />
          </SettingRow>
          <SettingRow title="仅允许这台手机" subtitle="留空允许局域网内的手机连接。" stacked>
            <SlInput
              aria-label="允许的手机 IPv4 地址"
              placeholder="手机 IPv4（可选）"
              modelValue={vm.form.phone}
              disabled={disabled}
              onUpdateModelValue={(value: string) => { vm.form.phone = value; }}
            />
          </SettingRow>
          <SettingRow title="妙播端口" subtitle="默认 8899，手机按这个端口连接。" stacked>
            <SlInput
              aria-label="妙播控制端口"
              modelValue={String(vm.form.controlPort)}
              disabled={disabled}
              onUpdateModelValue={(value: string) => { vm.form.controlPort = value; }}
            />
          </SettingRow>
          {status.connected ? (
            <NativeView className="receiver-details">
              <text>媒体帧 {status.frames} · MP3 {Math.floor(status.bytes / 1024)} KiB · 拉流 {status.readers}</text>
              {status.volume !== null ? <text>音箱已接受音量 {status.volume}%</text> : null}
            </NativeView>
          ) : null}
        </>
      ) : null}
      <NativeView className="field-actions">
        {!status?.running ? (
          <SlButton label="刷新" disabled={!!vm.pending} onClick={() => void vm.refresh()} />
        ) : null}
        {status?.supported && !status.running ? (
          <>
            <SlButton label={vm.pending === "check" ? "检查中…" : "检查环境"}
              disabled={disabled} onClick={() => void vm.act("check")} />
            <SlButton variant="filled" label={vm.pending === "start" ? "启用中…" : "启用妙播"}
              disabled={disabled} onClick={() => void vm.act("start")} />
          </>
        ) : null}
        {status?.running || status?.config.enabled ? (
          <SlButton variant="filled" label={vm.pending === "stop" ? "停止中…" : status.running ? "停止妙播" : "关闭自动启动"}
            disabled={!!vm.pending} onClick={() => void vm.act("stop")} />
        ) : null}
      </NativeView>
    </NativeView>
  );
}
