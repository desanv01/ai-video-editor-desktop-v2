const fs=require('node:fs'),assert=require('node:assert/strict'),res=require('../../desktop/node_modules/resedit')
const target=process.argv[2]
const version=require('../../desktop/package.json').version
assert(/^\d+\.\d+\.\d+-rebuild\.\d+$/.test(version))
const pe=res.NtExecutable.from(fs.readFileSync(target))
const resources=res.NtExecutableResource.from(pe)
const [info]=res.Resource.VersionInfo.fromEntries(resources.entries)
const parts=version.split(/\.|-rebuild\./).map(Number)
for(const lang of info.getAllLanguagesForStringValues()){
 const strings=info.getStringValues(lang)
 assert.equal(strings.ProductName,'Aivora')
 info.setFileVersion(...parts,lang.lang)
 info.setProductVersion(...parts,lang.lang)
 info.setStringValues(lang,{FileVersion:version,ProductVersion:version,OriginalFilename:'Aivora.exe',CompanyName:'Aivora'})
}
info.outputToResourceEntries(resources.entries)
resources.outputResource(pe)
fs.writeFileSync(target,Buffer.from(pe.generate()))
console.log('Checked and stamped',version)
