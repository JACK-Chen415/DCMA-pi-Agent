import type { FaultKnowledgeRecord } from "../knowledge-index.ts";

export const g120SourceId = "g120-cu240-fw47";
export const g120Revision = "04/2014 · A5E33839529C AA";
export const g120Reference = "G120 系列参考，需核对现场控制单元、固件和信号映射。";
export const g120Model = /G120(?!\d)|CU240[BE]-?2/i;
export const g120ManualUrl =
	"https://cache.industry.siemens.com/dl/files/523/99683523/att_42321/v1/G120_CU240BE-2_List_Manual_LH11_0414_chs.pdf";

// Page numbers refer to the printed Chinese manual. These are short lookup summaries.
const codes: [string, number, string][] = [
	["A05000", 729, "逆变器散热器温度偏高预警"],
	["F07011", 731, "电机过热故障"],
	["A07015", 732, "电机温度传感器报警"],
	["F07016", 732, "电机温度传感器故障"],
	["A07089", 734, "单位转换后无法激活功能块"],
	["F07800", 740, "未检测到功率单元"],
	["F07801", 740, "电机电流超限"],
	["F07900", 743, "检测到电机堵转"],
	["F07901", 744, "电机转速超限"],
	["F07902", 744, "电机失步"],
	["A07910", 745, "电机过热预警"],
	["F30001", 759, "功率单元过电流"],
	["F30002", 760, "直流母线过电压"],
	["F30003", 760, "直流母线欠压"],
	["F30004", 760, "逆变器散热器过热"],
	["F30005", 761, "功率单元热累积过载（I²t）"],
	["F30011", 761, "主电路缺相"],
	["F30015", 762, "电机供电电缆缺相"],
	["F30021", 763, "功率单元检测到接地故障"],
	["F30035", 768, "功率单元进风温度过高"],
];
const bits = [
	"接通就绪",
	"运行就绪",
	"运行使能",
	"存在故障",
	"OFF2 有效",
	"OFF3 有效",
	"禁止接通",
	"存在报警",
	"设定与实际转速有偏差",
	"请求控制",
	"达到最大转速",
	"电流、转矩或功率受限",
	"电机抱闸已打开",
	"电机超温报警",
	"电机正转",
	"变频器过载报警",
];
for (const [bit, meaning] of bits.entries()) {
	const active = [4, 5, 8, 11, 13, 15].includes(bit) ? 0 : 1;
	codes.push([`r0052.${bit}`, 39, `状态字 1 第 ${bit} 位为 ${active} 时表示${meaning}`]);
}

export const g120Records: FaultKnowledgeRecord[] = codes.map(([code, page, meaning]) => ({
	id: g120SourceId + "-" + code,
	source_id: g120SourceId,
	source_file: "西门子 SINAMICS G120 CU240B-2 / CU240E-2 参数手册（固件 4.7，" + g120Revision + "）",
	locator: `第 ${page} 页`,
	page,
	title: code + " " + meaning,
	kind: "drive_fault_manual",
	trust: "manufacturer_summary",
	codes: [code],
	text: meaning,
	agent_use: g120Reference,
}));
