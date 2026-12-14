import { Card } from '../components/ui'

/**
 * 网络计算器：第一个模块「私有地址类别」。
 *
 * 按用户要求先只给三个文字选项与纯文字提示，不做交互、不做计算、不请求后端，
 * 也不读写地址库、不依赖当前 VRF 地址平面；后续模块等待下一步指令。
 */
export default function NetworkCalculatorView() {
  return (
    <Card title="私有地址类别" hint="纯文字提示">
      <div className="help" style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 12 }}>
        请选择要计算的私有子网类别：
      </div>
      <div className="kv">
        <div><b>A 类私有子网</b></div>
        <div><b>B 类私有子网</b></div>
        <div><b>C 类私有子网</b></div>
      </div>
    </Card>
  )
}
