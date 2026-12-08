const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const esbuild = require('esbuild');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
(async () => {
  const root = path.resolve(__dirname,'..'), gray = process.env.GRAYMATTER_RUNTIME_SOURCE || path.resolve(root,'..');
  const valor = process.env.GRAYMATTER_VALORIDE_SOURCE || path.resolve(root,'../../ValorIDE');
  const runtime = path.join(root,'runtime'); await fs.rm(runtime,{recursive:true,force:true}); await fs.mkdir(runtime);
  const portablePaths = ['scripts','mcp-server/index.js','mcp-server/package.json','mcp-server/lib'];
  const hasGit = Boolean(await fs.stat(path.join(gray,'.git')).catch(()=>undefined));
  const snapshot = hasGit ? execFileSync('git',['rev-parse','HEAD'],{cwd:gray,encoding:'utf8'}).trim() : 'reviewed source archive';
  if (hasGit) {
    const tar = path.join(root,'runtime-source.tar');
    try {
      execFileSync('git',['archive','--output',tar,snapshot,...portablePaths],{cwd:gray,timeout:30000});
      execFileSync('/usr/bin/tar',['-xf',tar,'-C',runtime]);
    } finally { await fs.rm(tar,{force:true}); }
  } else {
    // A source-review archive can supply the exact portable source snapshot without Git metadata.
    for (const relative of portablePaths) {
      const target = path.join(runtime,relative);
      await fs.mkdir(path.dirname(target),{recursive:true});
      await fs.cp(path.join(gray,relative),target,{recursive:true});
    }
  }
  // The existing source builder runs from private extension storage, with private toolchains as needed.
  const payload=path.join(root,'lite-source.tar.gz');
  const sourceTar=path.join(root,'lite-source.tar');
  const tarOptions={timeout:30000,env:{...process.env,COPYFILE_DISABLE:'1'}};
  try {
    if (hasGit) {
      // Package the same committed snapshot as the embedded MCP runtime. Do not
      // sweep up untracked local databases, credentials, or draft artifacts.
      execFileSync('git',['archive','--output',sourceTar,snapshot,'--','.',
        ':(exclude)vscode-extension',':(exclude)artifacts',':(exclude)logs',
        ':(exclude)chatgpt-app-submission.json',':(exclude).codex',':(exclude).aws',
        ':(exclude,glob)**/target/**',':(exclude,glob)**/node_modules/**',
        ':(exclude,glob)**/*.jar',':(exclude,glob)**/*.skill',':(exclude,glob).run-*/**',
        ':(exclude,glob)**/.env*',':(exclude,glob)**/admin.env'
      ],{cwd:gray,...tarOptions});
    } else {
      execFileSync('/usr/bin/tar',['-cf',sourceTar,'--exclude=.git','--exclude=node_modules','--exclude=target','--exclude=.vaix','--exclude=.graymatter','--exclude=.graymatter-lite','--exclude=.run-*','--exclude=.tmp-*','--exclude=tmp','--exclude=dist','--exclude=output','--exclude=*.skill','--exclude=admin.env','--exclude=.DS_Store','--exclude=._*','--exclude=.env*','--exclude=vscode-extension','--exclude=artifacts','--exclude=logs','--exclude=chatgpt-app-submission.json','--exclude=.agents','--exclude=.codex','--exclude=.aws','--exclude=*.vsix','-C',gray,'.'],tarOptions);
      // Mandatory Lite self-tests need this public catalog.
      const catalog='.agents/plugins/marketplace.json';
      await fs.access(path.join(gray,catalog));
      execFileSync('/usr/bin/tar',['-rf',sourceTar,'-C',gray,catalog],tarOptions);
    }
    await fs.writeFile(payload,gzipSync(await fs.readFile(sourceTar)));
  } finally { await fs.rm(sourceTar,{force:true}); }
  const payloadBytes=await fs.readFile(payload);
  if(payloadBytes.length>32*1024*1024)throw new Error('Lite source exceeds the supported 32 MiB limit. Remove generated artifacts from the source payload before packaging.');
  await fs.writeFile(path.join(root,'lite-source.json'),JSON.stringify({version:1,sha256:createHash('sha256').update(payloadBytes).digest('hex'),sizeBytes:payloadBytes.length,license:'AGPL-3.0-only',source:snapshot},null,2)+'\n');
  const shared = path.join(root,'shared'); await fs.mkdir(shared,{recursive:true});
  await esbuild.build({stdin:{contents:`export { connectLocalGrayMatterCommand } from ${JSON.stringify(path.join(valor,'src/commands/graymatter/localGrayMatterCommand.ts'))};`,resolveDir:valor,loader:'ts'},outfile:path.join(shared,'onboarding.cjs'),bundle:true,platform:'node',format:'cjs',external:['vscode'],tsconfig:path.join(valor,'tsconfig.json'),metafile:true}).then(async result=>{
    const inputs=Object.keys(result.metafile.inputs); if(inputs.some(file=>file.endsWith('/McpHub.ts')))throw new Error('Unexpected ValorIDE runtime coupling');
    await fs.writeFile(path.join(root,'shared-source-proof.json'),JSON.stringify({kind:'Build-time reuse of tested ValorIDE host adapter; no ValorIDE runtime',inputs,bytes:(await fs.stat(path.join(shared,'onboarding.cjs'))).size},null,2)+'\n');
  });
  const bundle = await esbuild.build({entryPoints:[path.join(root,'src/extension.ts')],outfile:path.join(root,'dist/extension.cjs'),bundle:true,platform:'node',format:'cjs',external:['vscode'],target:'node20',metafile:true});
  await esbuild.build({entryPoints:[path.join(root,'src/liteSource.ts')],outfile:path.join(root,'dist/lite-source-tests.cjs'),bundle:true,platform:'node',format:'cjs',target:'node20'});
  const licenses = new Map();
  for (const input of Object.keys(bundle.metafile.inputs)) {
    if (!input.includes('node_modules')) continue;
    let directory = path.dirname(path.resolve(input));
    while (directory !== path.dirname(directory)) {
      const metadata = await fs.readFile(path.join(directory,'package.json'),'utf8').then(JSON.parse).catch(()=>undefined);
      if (metadata?.name) {
        if (!licenses.has(metadata.name)) {
          const names=(await fs.readdir(directory)).filter(name=>/^(?:license|copying)(?:[.\-]|$)/i.test(name));
          if (!names.length) throw new Error(`License missing for bundled ${metadata.name}`);
          licenses.set(metadata.name,`${metadata.name} ${metadata.version} (${metadata.license})\n${(await Promise.all(names.map(name=>fs.readFile(path.join(directory,name),'utf8')))).join('\n')}`);
        }
        break;
      }
      directory=path.dirname(directory);
    }
  }
  const adapterLicense=await fs.readFile(path.join(valor,'LICENSE'),'utf8');
  await fs.writeFile(path.join(root,'THIRD_PARTY_NOTICES.txt'),`ValorIDE local setup adapter (Apache-2.0)\n${adapterLicense}\n\n${[...licenses.values()].join('\n\n'+'='.repeat(72)+'\n\n')}`);
  // media/icon.png is a reviewed higher-resolution rendering of the existing brand icon.
  await fs.access(path.join(root,'media/icon.png'));
  console.log('Built standalone GrayMatter extension with shared onboarding and portable runtime.');
})().catch(error=>{console.error(error.message);process.exitCode=1;});
