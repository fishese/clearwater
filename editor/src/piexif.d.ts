declare module 'piexifjs' {
 const piexif:{insert:(exif:string,jpeg:string)=>string;TAGS:Record<string,Record<number,{name:string;type:string}>>;dump:(data:Record<string,unknown>)=>string;load:(data:string)=>Record<string,Record<number,unknown>>};
 export default piexif;
}
