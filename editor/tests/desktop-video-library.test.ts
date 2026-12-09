import {expect,it} from 'vitest';
import {analyse,makeVideoRecipe} from '../src/core/engine';
import {desktopVideoItem,type DesktopVideoRecord} from '../src/desktop-video-library';

const record:DesktopVideoRecord={id:'one',name:'example.mp4',size:23,lastModified:1,addedAt:2,status:'ready'};

it('distinguishes a new video from a valid or unreadable saved recipe',()=>{
  expect(desktopVideoItem(record)).toMatchObject({recipe:undefined,desktopRecipeError:undefined});
  const recipe=makeVideoRecipe(analyse(new Uint8ClampedArray([40,60,80,255]),1,1));
  expect(desktopVideoItem({...record,recipe})).toMatchObject({recipe,desktopRecipeError:undefined});
  const futureRecipe={...recipe,version:2,futureSetting:{value:42}};
  expect(desktopVideoItem({...record,recipe:futureRecipe})).toMatchObject({recipe:undefined,desktopRecipeError:{raw:futureRecipe}});
  expect(desktopVideoItem({...record,recipe:null}).desktopRecipeError).toEqual({raw:null});
});
