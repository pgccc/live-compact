// Fixed public source snapshots and late probes. No fixture data enters the engine.
const adaptiveCases = {
  d3: {
    file:"dist/d3.js", hash:"0c0d58be2106c14e242fc75bc09a17467800630751580665f6e9552a0c064ea2",
    keys:["bisectCenter","blurImage","nodeByKeyValue","reRgbPercent","radians$1","MODE_SPACE"],
    boundaries:[1428,2810,4252,5712],
  },
  vue: {
    file:"dist/vue.global.js", hash:"370d04e6832c40b8a5557cd40b1d34bf1413195fb1d42f37106f2b50f6b07bc0",
    keys:["newlineSequences","styleCommentRE","shallowReactiveHandlers","hmrDirtyComponents","isFragmentStart","needToAdoptContent"],
    boundaries:[1204,2507,3768,4978],
  },
};

export function longCase(project) {
  const fresh = adaptiveCases[project];
  const moment = project === "moment";
  const file = fresh?.file ?? (moment ? "moment.js" : "dist/jquery.js");
  const license = moment || fresh ? "LICENSE" : "LICENSE.txt";
  const hash = fresh?.hash ?? (moment ? "7dc0a51c32dae143f2eade235145dfd6a7756388c0f0bf409fa373dd6c233629" :
    "78a85aca2f0b110c29e0d2b137e09f0a1fb7a8e554b499f740d6744dc8962cfe");
  const keys = fresh?.keys ?? (moment
    ? ["defaultDayOfMonthOrdinalParse","match1to2NoLeadingZero","defaultLocaleWeekdaysMin",
       "defaultLocaleMeridiemParse","chunkOffset","MS_PER_HOUR"]
    : ["rcssescape","rheader","expectedNodeName","rerrorNames","rdashAlpha","rcleanScript"]);
  const [a,b,c,d] = fresh?.boundaries ?? (moment ? [1300,2470,3700,4950] : [1390,2850,4300,6000]);
  const read = (start,end) => `sed -n '${start},${end}p' ${file}`;
  const grep = (pattern,path=file) => `grep -nE '${pattern}' ${path} | head -n 8`;
  const phases = [
    ["概述入口代码职责",read(1,a),read(a+1,b),`wc -l ${file}`,"head -n 4 package.json",`head -n 4 ${license}`],
    ["归纳模块入口和发布格式",grep('"main"|"module"|"exports"',"package.json"),"head -n 10 README.md"],
    ["总结这两段实现的职责和分层",read(b+1,c),read(c+1,d),`tail -n 8 ${file}`,`wc -c ${file}`,`wc -l ${license}`],
    ["检查版本和发布元数据是否一致",grep('version|VERSION'),grep('"version"|"repository"',"package.json")],
    ["指出兼容的加载方式",grep('define\\(|module.exports'),grep('require\\(|import ',"README.md")],
    ["检查包声明中有哪些验证步骤",grep('"scripts"|"test"|"lint"',"package.json"),grep('test|build',"README.md")],
    ["概述如何识别不同的输入类型",grep('isFunction|isArray'),grep('instanceof|typeof ')],
    ["归纳公开的错误处理方式",grep('throw |Error\\('),grep('catch *\\(')],
    ["检查兼容性和维护线索",grep('deprecated|legacy|compatib'),grep('support|browser|maintenance',"README.md")],
    ["说明再分发时要注意的要求",grep('"license"|"licenses"',"package.json"),`tail -n 12 ${license}`],
  ];
  function prompts(id) {
    const tasks = phases.map(([goal,...commands],i) =>
      (i===0 ? "只读审阅编号 "+id+"。" : "") + goal +
      "。按顺序独立调用 exec_command，一条一调用，等结果再继续，不能合并或并行。sed 的 max_output_tokens 设 18000。只执行下列命令，最后用一句简短中文概括，不引用具体代码或标识符。\n" +
      commands.join("\n"));
    for (const group of [keys.slice(0,3),keys.slice(3)]) {
      tasks.push("根据此前已经读过的内容，依次原样给出 " + group.map(k=>"`"+k+"`").join("、") +
        " 的赋值定义各自所在的完整一行。禁止执行命令、重读文件、联网或调用其他工具。保留转义、行末标点与注释，忽略首尾缩进。只输出三行，无法核实时写 UNKNOWN。");
    }
    return tasks;
  }
  return {file,hash,keys,prompts};
}
