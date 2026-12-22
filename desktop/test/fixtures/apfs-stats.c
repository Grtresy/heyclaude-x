// APFS reports exclusive bytes separately from logical length and st_blocks.
#include <sys/attr.h>
#include <unistd.h>
#include <stdio.h>
#include <stdint.h>
int main(int argc,char **argv){
    struct attrlist attrs={.bitmapcount=ATTR_BIT_MAP_COUNT,.forkattr=ATTR_CMNEXT_PRIVATESIZE|ATTR_CMNEXT_CLONEID};
    for(int i=1;i<argc;i++){
        struct __attribute__((packed)) {uint32_t length;uint64_t bytes,id;} v={0};
        if(getattrlist(argv[i],&attrs,&v,sizeof v,FSOPT_ATTR_CMN_EXTENDED)||v.length!=sizeof(v)){
            perror("getattrlist");return 1;
        }
        printf("%llu %llu\n",v.bytes,v.id);
    }
}
