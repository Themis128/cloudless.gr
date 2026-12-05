#!/bin/bash
set -e
P=$(lsblk -ln -o NAME,LABEL | awk '$2=="rootfs"{print $1}' | head -1 | sed 's/[^a-z]//g')
echo "partition=$P"
mount /dev/${P} /mnt/rf
echo '--- vermagic of 8192cu ---'
modinfo -F vermagic /mnt/rf/lib/modules/3.4.5-default/8192cu.ko 2>&1 | head -1
echo '--- renaming module dir to 3.4.5+ ---'
mv /mnt/rf/lib/modules/3.4.5-default "/mnt/rf/lib/modules/3.4.5+"
ls /mnt/rf/lib/modules/
echo '--- depmod ---'
depmod -b /mnt/rf "3.4.5+" 2>&1 | head -3
ls -la "/mnt/rf/lib/modules/3.4.5+/modules.dep"
sync
umount /mnt/rf && echo CLEAN-UNMOUNT
