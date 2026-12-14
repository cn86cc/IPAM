import { Card } from '../components/ui'

/**
 * 网络计算器：第一个模块「私有地址类别」。
 *
 * 按用户要求：三个选项文字 + 各自的地址范围与掩码，提示语与 hint 已删除；
 * 不做交互、不做计算、不请求后端，也不读写地址库、不依赖当前 VRF 地址平面。
 * 页头描述已改为本页面功能介绍；后续模块等待下一步指令。
 */
export default function NetworkCalculatorView() {
  return (
    <Card title="私有地址类别">
      <div className="kv">
        <div className="inline"><b>A 类私有子网</b><small className="calc-range">10.0.0.0/8，掩码 255.0.0.0</small></div>
        <div className="inline"><b>B 类私有子网</b><small className="calc-range">172.16.0.0/12，掩码 255.240.0.0</small></div>
        <div className="inline"><b>C 类私有子网</b><small className="calc-range">192.168.0.0/16，掩码 255.255.0.0</small></div>
      </div>
    </Card>
  )
}
